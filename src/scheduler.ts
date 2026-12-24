import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { PartialRollbackConflict } from "./control-error.ts";
import { type AuditActor, type AuditOutcome, currentActor } from "./audit-log.ts";
import { CpeAnswerFormatError, CpeApiError, CpeEncryptionUnavailableError, LOGIN_UNCONFIRMED_CODE, LoginMethodError, ReentrantCpeSessionError, hashCredentialsFingerprint } from "./session-errors.ts";
import { CpeControlValidationError, type GlobalTelemetrySnapshot, type PersistedLockState, sectionUnavailableCode } from "./cpe-domain.ts";
import { DeviceAccess, type DeviceAccessSnapshot, RESTORE_FORM, type WriteCheck, type WriteFormAttempt, type WriteResultRecord, modelLabel, newWriteCheck, withKnownForm } from "./device-access.ts";
import { type ApiErrorSnapshot, type DeviceProbeResult, type LoginScheme, type TokenFlow, hardwareSeenIn, isRouterErrorCode, isDeviceProbeResult, withNicknameRow } from "./device-profile.ts";
import { type DeviceFeature, CONTROL_FEATURES, type ControlAction, type ReadSection, type SecuritySwitch, type WriteFeature } from "./features.ts";
import { verifiedModelsLabel } from "./firmware.ts";
import { type I18nKey, t } from "./i18n.ts";
import { ListenerFailureLog } from "./listener-failures.ts";
import { ROUTER_FAMILY_LABELS, routerFamilyOf, type RouterFamily } from "./router-family.ts";
import { type ConnectionOptions, type ConnectionSettings, type KnownLogin, type RouterConnection, connectionSettings, presentedCertificate, routerConnection } from "./drivers/connection.ts";
import { normalizeCpeUrl } from "./config.ts";
import { type ConnectionPauseStatus, PAUSE_MAX_MINUTES, type PauseBlock, checkPauseMinutes, isPauseRecord } from "./connection-pause.ts";
import { detectRouterFamily } from "./drivers/detect.ts";
import type { RouterCertificate } from "./router-trust.ts";
import type { ControlSummary, PublicProbePath, SchedulerPriority, WriteContext } from "./router-contract.ts";
import type { RouterDriver, RouterSession, RouterSessionContext } from "./router-session.ts";
import type { SessionClient } from "./session-client.ts";
import { type AlertEventRecord, type EncryptedStateStore, MAX_IDENTIFIED_ROUTERS, keptWrites } from "./state-store.ts";
import type { CircuitBreakerState, CpeLoginState, SessionExecutionOutcome } from "./types.ts";

export type SchedulerMode =
  | "idle"
  | "polling"
  | "yielding_browser"
  | "circuit_tripped"
  | "cpe_unreachable"
  | "standby_peer"
  /** Its owner paused the connection (FengSui settings → Router): no session, no request, until the pause ends. */
  | "paused";

export interface AvoidanceBroadcastPayload {
  active: boolean;
  layer: 1 | 2 | null;
  stateCode: string | null;
  sinceIso: string | null;
  cooldownUntilMs: number | null;
  messageZh: string;
  messageEn: string;
}

export interface ControlAppliedEvent {
  action: string;
  tsIso: string;
  summaryZh: string;
  summaryEn: string;
  lockState?: PersistedLockState;
  widensOnly?: true;
  wanIntent?: ControlSummary["wanIntent"];
  /**
   * The endpoints it wrote and its read-back: for a generic write on a model nobody verified (phase 3), and
   * for a verified router's cellular write whose read-back differs or could not be read.
   */
  check?: WriteCheck;
}

/** A redial or reboot counts as done once a poll shows the connection or uptime started after it (seconds of clock slack). */
const RESTART_SLACK_SEC = 30;
/** Before this long a poll that shows no restart proves nothing yet (the router may not have gone down). */
const RESTART_GRACE_MS = 120_000;
/** No poll could tell by then: the check ends `unknown`. */
const RESTART_DEADLINE_MS = 15 * 60_000;

/** Another FengSui daemon (another host) leads for this CPE; this one stays off the router. */
export interface PeerStandbyState {
  active: boolean;
  peerAddress: string | null;
  sinceIso: string | null;
}

export interface SchedulerStatusSnapshot {
  mode: SchedulerMode;
  running: boolean;
  avoidance: AvoidanceBroadcastPayload;
  peerStandby: PeerStandbyState;
  circuitBreaker: CircuitBreakerState;
  lastSessionHoldMs: number | null;
  totalSessionsCompleted: number;
  browserYieldCount: number;
  queueDepth: number;
  lastError: string | null;
  /** The router's model as the write gate sees it, and whether FengSui may write to it. */
  device: DeviceAccessSnapshot;
  /** The pause of the connection its owner asked for, and whether one can begin now. */
  pause: ConnectionPauseStatus;
}

export class BrowserSessionYieldedError extends Error {
  readonly statusCode = 409;
  readonly messageZh: string;
  readonly messageEn: string;

  constructor() {
    const zh = t("zh-CN", "controls.yielded_cannot_mutate");
    const en = t("en", "controls.yielded_cannot_mutate");
    super(zh);
    this.name = "BrowserSessionYieldedError";
    this.messageZh = zh;
    this.messageEn = en;
  }
}

/**
 * Writes the router answers only once it has done them, which may take minutes: an operator scan or
 * selection (the H168-383's own page waits 240 s for each; the router took 76 s and 27 s on
 * 2026-11-13) and a network mode change (its page waits 90 s). Their session may be held this long
 * instead of the client's bound; every other write keeps it. So may a router's own scan for nearby
 * cells: an NRadio answers one after up to 60 s, and its page then asks on for the result.
 */
export const CONTROL_HOLD_MS: Readonly<Partial<Record<ControlAction, number>>> = {
  scan_operators: 250_000,
  select_operator: 250_000,
  auto_restore_operator: 250_000,
  set_network_mode: 120_000,
  auto_restore_network_mode: 120_000,
  scan_neighbors: 150_000,
};

/** A control was refused because another FengSui daemon drives this CPE (`409 PEER_DAEMON_ACTIVE`). */
export class PeerDaemonStandbyError extends Error {
  readonly statusCode = 409;
  readonly peerAddress: string | null;

  constructor(peerAddress: string | null) {
    super(t("en", "controls.peer_daemon_active", { address: peerAddress ?? "?" }));
    this.name = "PeerDaemonStandbyError";
    this.peerAddress = peerAddress;
  }
}

/**
 * A write the gate refused on a model FengSui was not verified on. This class: FengSui has no
 * implementation of the write for that router, or the router lacks what it needs (`409
 * DEVICE_UNVERIFIED_READ_ONLY`). Its subclass `DeviceWriteDisabledError`: its owner turned the write
 * off. Either way nothing reached the router.
 */
export class DeviceReadOnlyError extends Error {
  readonly statusCode = 409;
  /** What REST and MCP answer with. */
  readonly errorCode: "DEVICE_UNVERIFIED_READ_ONLY" | "DEVICE_WRITE_DISABLED";
  /** The router's model as it may be shown (`?` when it is not plain text). */
  readonly model: string;
  /** The feature the refused write belongs to (`null`: refused before it was known, e.g. an MCP tool). */
  readonly feature: DeviceFeature | null;
  readonly messageZh: string;
  readonly messageEn: string;

  constructor(model: string, feature: DeviceFeature | null, disabled = false) {
    const key = disabled ? "controls.device_write_disabled" : "controls.device_read_only";
    const params = { model, verified: verifiedModelsLabel() };
    const en = t("en", key, params);
    super(en);
    this.name = "DeviceReadOnlyError";
    this.errorCode = disabled ? "DEVICE_WRITE_DISABLED" : "DEVICE_UNVERIFIED_READ_ONLY";
    this.model = model;
    this.feature = feature;
    this.messageZh = t("zh-CN", key, params);
    this.messageEn = en;
  }
}

/**
 * A write FengSui implements for this router, refused because its owner turned it off for the model
 * under FengSui settings → Device (`409 DEVICE_WRITE_DISABLED`). Nothing reached the router.
 */
export class DeviceWriteDisabledError extends DeviceReadOnlyError {
  constructor(model: string, feature: DeviceFeature | null) {
    super(model, feature, true);
    this.name = "DeviceWriteDisabledError";
  }
}

/** What the write gate judges a write by: its action, and of the security switches the ones it is about. */
interface WriteGate {
  action: ControlAction;
  switches?: ReadonlyArray<SecuritySwitch>;
}

/** A refusal after an earlier independent operation in the same request went through. */
export class PartialControlError extends Error {
  readonly reason: DeviceReadOnlyError | DeviceNotIdentifiedError;

  constructor(reason: DeviceReadOnlyError | DeviceNotIdentifiedError) {
    super("Write permission changed. Some changes were already sent. Refresh the router settings before trying again.");
    this.reason = reason;
  }
}

/**
 * A write whose own session could not read the router's model (it had not been seen in this run):
 * nothing was written (`409 DEVICE_NOT_IDENTIFIED`).
 */
export class DeviceNotIdentifiedError extends Error {
  readonly statusCode = 409;
  readonly messageZh: string;
  readonly messageEn: string;

  constructor() {
    const en = t("en", "controls.device_not_identified");
    super(en);
    this.name = "DeviceNotIdentifiedError";
    this.messageZh = t("zh-CN", "controls.device_not_identified");
    this.messageEn = en;
  }
}

/**
 * The connection is paused (FengSui settings → Router): until the pause ends FengSui opens no session and
 * sends the router nothing, so a write is refused before any session and a login-free request is
 * not sent either (`409 ROUTER_PAUSED`). Reads are skipped without an error.
 */
export class ConnectionPausedError extends Error {
  readonly statusCode = 409;
  readonly messageZh: string;
  readonly messageEn: string;
  readonly pause: ConnectionPauseStatus;

  constructor(pause: ConnectionPauseStatus) {
    const en = t("en", "controls.router_paused");
    super(en);
    this.name = "ConnectionPausedError";
    this.messageZh = t("zh-CN", "controls.router_paused");
    this.messageEn = en;
    this.pause = pause;
  }
}

/**
 * A write that was still waiting in the queue when the connection was pointed at another router
 * (another brand, or the same brand at another address): its input was checked against the earlier
 * router and it was meant for that one, so it is dropped and nothing is sent to either
 * (`409 CONNECTION_CHANGED`).
 */
export class ConnectionChangedError extends Error {
  readonly statusCode = 409;
  readonly messageZh: string;
  readonly messageEn: string;

  constructor() {
    const en = t("en", "controls.connection_changed");
    super(en);
    this.name = "ConnectionChangedError";
    this.messageZh = t("zh-CN", "controls.connection_changed");
    this.messageEn = en;
  }
}

/**
 * The anti-brute-force breaker is open (`108006`/`108002`/`108001` wrong credentials, `108007`
 * router lockout): thrown for the call that tripped it and for every control while it stays
 * latched, which then makes no login attempt at all (`423 CIRCUIT_BREAKER_OPEN`).
 */
export class CircuitBreakerOpenError extends CpeApiError {
  readonly statusCode = 423;
  readonly circuitBreaker: CircuitBreakerState;

  constructor(circuitBreaker: CircuitBreakerState) {
    const code = circuitBreaker.code ?? "unknown";
    super(
      code,
      code === "108007"
        ? "circuit breaker open: the router has locked logins; once the lock has expired, POST /api/session/reset-breaker"
        : code === "115002"
          ? "circuit breaker open: the router wants its admin password changed on its own web page first; then save the new password in the console"
          : "circuit breaker open: no further login attempts until the router password is corrected in the console (FengSui settings → Router tests it once and, if it logs in, saves it and clears the breaker)",
      { remainCount: circuitBreaker.remainCount ?? null, waitTime: circuitBreaker.waitTime ?? null }
    );
    this.name = "CircuitBreakerOpenError";
    this.circuitBreaker = circuitBreaker;
  }
}

/** The login scheme of a stored identification, when it reads as one (state written by any version). */
function storedLoginScheme(probe: unknown): LoginScheme | null {
  return isDeviceProbeResult(probe) ? probe.identity.loginScheme : null;
}

/** The breaker state reported to adapters (the password fingerprint never leaves the client). */
function publicBreakerState(cb: CircuitBreakerState): CircuitBreakerState {
  return {
    tripped: cb.tripped,
    code: cb.code,
    reason: cb.reason,
    trippedAtIso: cb.trippedAtIso,
    remainCount: cb.remainCount ?? null,
    waitTime: cb.waitTime ?? null,
  };
}

/** No router password yet (first start before the console's setup): nothing may log in. */
export class CpeNotConfiguredError extends Error {
  readonly statusCode = 409;

  constructor() {
    super("The router connection is not set up yet: finish the setup in the web console");
    this.name = "CpeNotConfiguredError";
  }
}

/** One audit record of a write that reached the queue (`control:audit`). */
export interface ControlAuditEvent {
  /** The caller, captured where the write was requested (the queue runs tasks in its own context). */
  actor: AuditActor;
  action: string;
  outcome: AuditOutcome;
  detail: string | null;
}

/** A router connection the console wants to switch to. */
export interface ConnectionCandidate {
  url: string;
  username: string;
  password: string;
  family?: RouterFamily;
  /** The certificate its owner trusted for this router, by fingerprint (`null` or left out: the usual verification). */
  certFingerprint?: string | null;
}

export type ConnectionTestResult =
  | {
      ok: true;
      holdMs: number;
      model: string | null;
      firmware: string | null;
      /** How the test logged in, settled before the password went out. */
      loginScheme: LoginScheme;
      tokenFlow: TokenFlow;
      /** The login offered an ECC key whose signature verified (the encrypted channel). */
      ecc: boolean;
    }
  | {
      ok: false;
      reason:
        | "invalid_url"
        | "wrong_password"
        | "last_attempt"
        | "locked"
        | "password_change_required"
        | "unsupported_login"
        | "scram_refused"
        | "unconfirmed_login"
        | "human_logged_in"
        | "unreachable"
        | "standby"
        /** The connection is paused (FengSui settings → Router): a test would talk to the router, so none ran. */
        | "paused"
        | "router_error"
        /** Brand detection: the router answered none of the families' login-free requests (no password went out). */
        | "unknown_brand"
        /** An HTTPS router whose certificate nothing vouches for and its owner has not trusted yet (no request went out). */
        | "untrusted_certificate"
        /** The router presents another certificate than the one trusted for it (no request went out). */
        | "certificate_changed";
      code: string | null;
      /** The certificate the router presents, with the two certificate reasons: for its owner to compare and trust. */
      certificate?: RouterCertificate;
      /** Login attempts the router says are left (after a wrong password). */
      remainCount: number | null;
      /** Seconds until the router lifts its login lock. */
      waitTimeSec: number | null;
      message: string;
    };

/** A connection test and, when its session logged in, the device probe that session ran. */
export interface ConnectionTestOutcome {
  result: ConnectionTestResult;
  probe: DeviceProbeResult | null;
}

export class SchedulerQueueFullError extends Error {
  readonly statusCode = 503;

  constructor(maxDepth: number) {
    super(`CPE session scheduler queue is full (maxDepth=${maxDepth}); retry shortly`);
    this.name = "SchedulerQueueFullError";
  }
}

export class SchedulerStoppedError extends Error {
  readonly statusCode = 503;
  /**
   * The stop cut a write short in its session: its request may have reached the router, so this is
   * not a refusal (`isRefusal`). `false`: the work never started (it was still waiting, or FengSui
   * was already stopping).
   */
  readonly interrupted: boolean;

  constructor(interrupted = false) {
    super(interrupted ? "FengSui stopped while this change was being made: it may or may not have taken effect on the router" : "CPE session scheduler is stopping");
    this.name = "SchedulerStoppedError";
    this.interrupted = interrupted;
  }
}

interface QueuedTask<T> {
  priority: SchedulerPriority;
  execute: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

const PRIORITY_WEIGHT: Readonly<Record<SchedulerPriority, number>> = {
  high: 0,
  normal: 1,
  low: 2,
};

export interface MutexSessionSchedulerOptions {
  /** Where and how to reach the router (FengSui settings → Router); an empty password: not set up yet. */
  connection: ConnectionOptions;
  stateStore: EncryptedStateStore;
  /**
   * The router's family (FengSui settings → Router; default `huawei`): which brand's session client and
   * session object the connection is built with (`src/drivers/connection.ts`), so no request of one
   * brand's interface reaches a router of another.
   */
  family?: RouterFamily;
  maxQueueDepth?: number;
  layer2InitialBackoffMs?: number;
  layer2MaxBackoffMs?: number;
  /** How long `stop()` lets an in-flight session finish before cancelling it (default 2 s). */
  stopGraceMs?: number;
  /**
   * `CPE_ALLOW_LEGACY_LOGIN_AFTER_SCRAM` (default `false`): let the console's connection test look
   * for a legacy login method although this router has logged in with SCRAM before (it was replaced
   * by an older model at the same address). Background sessions keep to SCRAM either way.
   */
  allowLegacyLoginAfterScram?: boolean;
  /** The wall clock a pause of the connection is timed by (tests set it). */
  now?: () => number;
  /** Where a listener that throws is reported (the daemon's log; absent: nowhere). */
  log?: (line: string) => void;
}

/**
 * Single-instance Mutex Ephemeral Session Scheduler & Polite Browser Avoidance Engine: the only
 * path from FengSui to an authenticated router session, whatever the brand.
 *
 * - Is given where the router is and which brand it is, and holds the connection built from the
 *   two (`src/drivers/connection.ts`): the brand's driver (`driver`), its session client, and how a
 *   session of it opens as that brand's `RouterSession`. New credentials or another address for the
 *   same brand go to that connection; another brand gets a connection of its own, between two
 *   sessions. One read path (`read`) and one write path (`control`, `refuse`), the same for every
 *   brand; only the backend (`src/router-backend.ts`) calls them, so no service touches a client or
 *   a session.
 * - Serializes all sessions (background polling, SMS, Web REST, MCP, Telegram) through one
 *   priority queue (`high` controls > `normal` reads > `low` sweeps).
 * - Enforces dual-layer human browser avoidance (`state-login != -1` + cross-IP `108003` with an
 *   exponential anti-flapping cooldown) and broadcasts `session:avoidance` only on transitions.
 *   Avoidance follows the client's `respectBrowserSession` setting (`RESPECT_BROWSER_SESSION`).
 * - Persists `108006`/`108007` circuit-breaker latches across restarts via `EncryptedStateStore`
 *   and raises a `CIRCUIT_<code>` alert the first time the breaker trips.
 * - The write gate decides every write: in the queue, and again in the write's own session, where a
 *   model not seen in this run is read first. A brand with no verified model writes experimentally:
 *   what each write sent (command names) and its read-back are recorded.
 */
export class MutexSessionScheduler extends EventEmitter {
  readonly stateStore: EncryptedStateStore;
  /** The router's model and what FengSui may do with it (the write gate, `src/device-access.ts`). */
  readonly device = new DeviceAccess();
  readonly maxQueueDepth: number;
  readonly layer2InitialBackoffMs: number;
  readonly layer2MaxBackoffMs: number;
  readonly stopGraceMs: number;
  readonly #allowLegacyLoginAfterScram: boolean;

  /** Where and how the router is reached: what the connection in use was built from, and what the next one is. */
  #settings: ConnectionSettings;
  /** The router's family. */
  #family: RouterFamily;
  /** The connection in use: its brand's driver, the client that holds its sessions, and how a session of it is opened. */
  #connection: RouterConnection;
  /** One more each time the connection is pointed at another router (another address or brand): what waited for the earlier one is not this one's. */
  #routerEpoch = 0;
  #lastModem = "";
  #nicknameObservation = -1;
  #accessGeneration = 0;
  #identityPending = false;
  #anonymousRouter: string | null = null;
  #initialized = false;
  #stopping = false;
  #mode: SchedulerMode = "idle";
  /** The last mode the log was told of: every mode but `polling`, which each session passes through. */
  #loggedMode: SchedulerMode = "idle";
  /** Login attempts the router said were left after the console's last failed connection test. */
  #remainingLogins: number | null = null;
  /** The throwaway client of a console connection test while its session runs (stop() cancels it as well). */
  #testClient: SessionClient<unknown> | null = null;
  #lastError: string | null = null;
  #running = false;

  #avoidanceActive = false;
  #avoidanceLayer: 1 | 2 | null = null;
  #avoidanceStateCode: string | null = null;
  #avoidanceSinceIso: string | null = null;
  #layer2CooldownUntilMs: number | null = null;
  #layer2CooldownUntilMono: number | null = null;
  #consecutiveLayer2Yields = 0;

  #queue: Array<QueuedTask<unknown>> = [];
  #draining = false;
  /** When the task running now began, by the monotonic clock (`null`: none is running). */
  #taskStartedMono: number | null = null;
  #peerStandby: PeerStandbyState = { active: false, peerAddress: null, sinceIso: null };
  /** Generic redials and reboots waiting for the polls to show them (record id → what to look for). */
  #pendingRestarts = new Map<string, { kind: "reboot" | "reconnect"; requestedAtMs: number }>();
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #listenerFailures: ListenerFailureLog;
  /**
   * The pause its owner asked for: its end by the wall clock (kept in state.json) and, within this
   * run, by the monotonic clock, so a clock set back cannot stretch it.
   */
  #pause: { sinceMs: number; untilMs: number; untilMono: number } | null = null;
  #pauseTimer: ReturnType<typeof setTimeout> | null = null;
  /** What keeps a pause from beginning (self-healing's open watches); `null`: nothing does. */
  #pauseGuard: (() => PauseBlock | null) | null = null;
  /** Writes in their session right now (one at most: sessions run one at a time). */
  #writesInSession = 0;

  constructor(options: MutexSessionSchedulerOptions) {
    super();
    this.stateStore = options.stateStore;
    this.maxQueueDepth = options.maxQueueDepth ?? 32;
    this.layer2InitialBackoffMs = options.layer2InitialBackoffMs ?? 45_000;
    this.layer2MaxBackoffMs = options.layer2MaxBackoffMs ?? 300_000;
    this.stopGraceMs = Math.max(0, options.stopGraceMs ?? 2000);
    this.#allowLegacyLoginAfterScram = options.allowLegacyLoginAfterScram === true;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (() => undefined);
    this.#listenerFailures = new ListenerFailureLog("scheduler", this.#log);
    this.#family = routerFamilyOf(options.family);
    this.device.setFamily(this.#family);
    this.#settings = connectionSettings(options.connection);
    this.#settings.certificateTrust?.use(this.#settings.cpeUrl, this.#settings.certFingerprint);
    this.#connection = routerConnection(this.#family, this.#settings, this.#sessionContext);
  }

  /** The family of the router connection in use. */
  getFamily(): RouterFamily {
    return this.#family;
  }

  /** Opaque connection binding for local automatic actions. No credentials enter it. */
  routerKey(model = "", identifier = ""): string {
    let origin = "";
    try {
      origin = new URL(this.#settings.cpeUrl).origin;
    } catch { /* No configured connection has no origin. */ }
    return crypto.createHash("sha256").update(JSON.stringify([origin, this.#family, model, identifier])).digest("hex");
  }


  get accessObservation(): number | null {
    return this.#identityPending ? null : this.#accessGeneration;
  }

  /** Timers and local names must use the same live identity, even before the next full poll. */
  get accessRouterKey(): string | null {
    if (this.#stopping || this.#paused() || !this.device.confirmed || !this.device.current) return null;
    if (this.#identityPending || this.#nicknameObservation !== this.device.observation) return null;
    return this.routerKey(this.device.current.model, this.#lastModem);
  }

  get nicknameScope(): string | null { return this.accessRouterKey; }

  /** Local-only edits need no router capability. With no selectable row
   * the native gate still owns the refusal code and its audit entry. */
  checkNicknameAccess(hasRows: boolean): void {
    if (hasRows && !this.device.disabledByOwner("deviceNickname")) return;
    const action = "set_device_nickname";
    try { this.#assertWritable({ action }); }
    catch (error) {
      this.#audit(currentActor(), action, "refused", error instanceof Error ? error.message : null);
      throw error;
    }
  }

  auditLocalNickname(outcome: AuditOutcome): void {
    this.#audit(currentActor(), "device_nickname.local", outcome, null);
  }

  /** The brand of the connection in use, before any session: what it reads, writes and checks. */
  get driver(): RouterDriver {
    return this.#connection.driver;
  }

  /** The client whose sessions, breaker and telemetry are the live connection's. */
  #active(): SessionClient<unknown> {
    return this.#connection.client;
  }

  /**
   * What the connection in use knows of how its router logs in (kept in state.json after every
   * session that changed it); a brand whose login learns nothing knows nothing.
   */
  get knownLogin(): KnownLogin {
    return this.#connection.knownLogin;
  }

  /** What every brand's session is given: what the daemon knows of the router, and where it tells what it saw. */
  readonly #sessionContext: RouterSessionContext = {
    device: this.device,
    noteRouterModel: (model, softwareVersion, identifier, partial) => this.noteRouterModel(model, softwareVersion, identifier, partial),
    noteNicknameRow: () => this.#noteNicknameRow(),
    accessObservation: () => this.accessObservation,
    observedModem: () => this.#lastModem,
    readSection: (section, read) => this.readSection(section, read),
    latestTelemetry: () => this.stateStore.getState().latestTelemetry,
  };

  /**
   * Hydrate encrypted runtime state and the persisted circuit-breaker latch (idempotent).
   */
  init(): void {
    if (this.#initialized) return;
    const loaded = this.stateStore.load();
    // Its own field since phase 2; state written before that keeps the stored identification's
    this.#connection.rememberLogin({ loginScheme: loaded.knownLoginScheme ?? storedLoginScheme(loaded.deviceProbe), eccSigned: loaded.eccSigned === true });
    // Only a likely model until this run sees the router report it (see `DeviceAccess`)
    this.device.remember(loaded.deviceProbe?.identity.model, loaded.deviceProbe?.identity.softwareVersion);
    // An earlier version may not have asked for everything a write goes by now: that counts as not known yet
    this.device.noteProbe(loaded.deviceProbe, true);
    if (!loaded.latestTelemetry?.device.sensitiveRedacted) this.#lastModem = loaded.latestTelemetry?.device.imei ?? "";
    this.device.restoreReads(loaded.deviceReads);
    // A redial or reboot an earlier run left pending: its polls are gone, so nothing can decide it now
    if (loaded.genericWrites.some((r) => r.readback === "pending")) {
      this.stateStore.update({
        genericWrites: loaded.genericWrites.map((r) => (r.readback === "pending" ? { ...r, readback: "unknown" as const, reason: "no_evidence" as const } : r)),
      });
    }
    const latched = this.#active().hydrateCircuitBreaker(loaded.circuitBreaker);
    if (latched) {
      this.#setMode("circuit_tripped");
    }
    // A pause an earlier run began goes on to its own end: one that is over, or that would run longer than a pause may, is dropped
    const pause = loaded.connectionPause;
    const leftMs = isPauseRecord(pause) ? pause.untilMs - this.#now() : 0;
    if (isPauseRecord(pause) && leftMs > 0 && leftMs <= PAUSE_MAX_MINUTES * 60_000) this.#beginPause(pause.sinceMs, pause.untilMs);
    else if (pause !== null) this.stateStore.update({ connectionPause: null });
    this.#initialized = true;
  }

  /**
   * What must be settled before a pause may begin (self-healing's open watches: while one is open the
   * change it watches may still have to be put back, which a paused connection could not do).
   */
  setPauseGuard(guard: (() => PauseBlock | null) | null): void {
    this.#pauseGuard = guard;
  }

  /**
   * Pause the connection for `minutes` (whole, at most `PAUSE_MAX_MINUTES`), counted from now: no
   * session is opened and nothing is sent to the router until then. A read that is running ends as it
   * would have; reads are skipped and writes refused from here on, those already waiting included.
   * Refused while a change is still watched, and while one is being made: a write in its session ends
   * as it would have, and what it changed (a lock, a cellular setting) is watched from the moment it
   * applied, which a pause begun meanwhile would leave unwatched until its own end.
   */
  pauseConnection(minutes: number): ConnectionPauseStatus {
    const length = checkPauseMinutes(minutes);
    const blocked = this.#pauseBlock();
    if (blocked?.reason === "write") {
      throw new CpeControlValidationError("FengSui is in the middle of a change to the router. The connection can be paused once that change is done, in a moment");
    }
    if (blocked) {
      throw new CpeControlValidationError(
        "FengSui is still watching a change it made to the router (a lock or a cellular setting), which it puts back if the internet stays down. The connection can be paused once that is settled, a few minutes after the change"
      );
    }
    const now = this.#now();
    this.#beginPause(now, now + length * 60_000);
    this.stateStore.update({ connectionPause: { sinceMs: now, untilMs: now + length * 60_000 } });
    void this.stateStore.flushAsync().catch(() => undefined);
    const status = this.getPauseStatus();
    this.#safeEmit("session:pause", status);
    this.#audit(currentActor(), "pause_connection", "applied", `paused for ${length} min`);
    this.raiseAlert({
      severity: "info",
      code: "CONNECTION_PAUSED",
      messageZh: t("zh-CN", "alerts.connection_paused", { minutes: length }),
      messageEn: t("en", "alerts.connection_paused", { minutes: length }),
    });
    return status;
  }

  /**
   * Wait for the session running now, if any, to end with its logout: `true` once none is, `false`
   * when one still ran after `maxWaitMs`. It opens nothing and sends nothing. A pause lets a read that
   * was running end as it would have; what is opened during the pause is counted from here.
   */
  async whenSessionEnds(maxWaitMs = 4000): Promise<boolean> {
    return await this.#active().waitForIdle(maxWaitMs);
  }

  /** End a pause now (nothing happens when none is running). */
  resumeConnection(): ConnectionPauseStatus {
    if (this.#paused()) {
      this.#endPause();
      this.#audit(currentActor(), "resume_connection", "applied", null);
    }
    return this.getPauseStatus();
  }

  /** The pause as the console and the status show it. */
  getPauseStatus(): ConnectionPauseStatus {
    const iso = (ms: number): string => new Date(ms).toISOString();
    const pause = this.#paused() ? this.#pause : null;
    if (pause) return { active: true, sinceIso: iso(pause.sinceMs), untilIso: iso(pause.untilMs), blocked: null };
    return { active: false, sinceIso: null, untilIso: null, blocked: this.#pauseBlock() };
  }

  /** What keeps a pause from beginning now: a change still watched, or one being made in its session. */
  #pauseBlock(): PauseBlock | null {
    return this.#pauseGuard?.() ?? (this.#writesInSession > 0 ? { reason: "write", untilIso: null } : null);
  }

  #beginPause(sinceMs: number, untilMs: number): void {
    const leftMs = Math.max(0, untilMs - this.#now());
    this.#pause = { sinceMs, untilMs, untilMono: performance.now() + leftMs };
    if (this.#pauseTimer) clearTimeout(this.#pauseTimer);
    // The end is announced when it comes, not only once somebody asks
    this.#pauseTimer = setTimeout(() => void this.#paused(), leftMs + 50);
    this.#pauseTimer.unref?.();
  }

  #endPause(): void {
    this.#pause = null;
    if (this.#pauseTimer) clearTimeout(this.#pauseTimer);
    this.#pauseTimer = null;
    // Off the router for a while: it may have been replaced, so its model is confirmed again before the next write
    this.device.forget();
    this.stateStore.update({ connectionPause: null });
    void this.stateStore.flushAsync().catch(() => undefined);
    this.#safeEmit("session:pause", this.getPauseStatus());
  }

  /** Whether the connection is paused right now; a pause whose time is up ends here. */
  #paused(): boolean {
    const pause = this.#pause;
    if (pause === null) return false;
    if (this.#now() < pause.untilMs && performance.now() < pause.untilMono) return true;
    this.#endPause();
    return false;
  }

  #assertNotPaused(): void {
    if (this.#paused()) throw new ConnectionPausedError(this.getPauseStatus());
  }

  /** A login-free request is a request: none while paused, nor while another daemon manages the router. */
  #assertMayAskRouter(): void {
    this.#assertNotPaused();
    if (this.#peerStandby.active) throw new PeerDaemonStandbyError(this.#peerStandby.peerAddress);
  }

  /** Accept sessions again after `stop()` and mark the background workload as running. */
  markRunning(running: boolean): void {
    this.#running = running;
    if (running) this.#stopping = false;
  }

  /**
   * Reject unstarted queued tasks, give an in-flight session `stopGraceMs` to finish (a control
   * write is never cut short without need), then cancel it: its `finally` logout still runs on a
   * fresh bounded signal, so the router's admin slot is free before the process exits. Finally
   * persist the breaker latch and flush encrypted state.
   */
  async stop(): Promise<void> {
    this.#running = false;
    this.#stopping = true;
    const stopped = new SchedulerStoppedError();
    if (this.#pauseTimer) clearTimeout(this.#pauseTimer);
    this.#pauseTimer = null;
    for (const queued of this.#queue.splice(0)) {
      queued.reject(stopped);
    }
    // A connection test runs its session on a throwaway client: it is cancelled and logged out the same way
    for (const client of [this.#connection.client, this.#testClient]) {
      if (client && !(await client.waitForIdle(this.stopGraceMs))) {
        client.abortActiveSession(stopped);
        await client.waitForIdle(4000);
      }
    }
    if (!this.#initialized) {
      return;
    }
    this.stateStore.update({ circuitBreaker: this.#active().getCircuitBreakerState() });
    await this.stateStore.flushAsync();
  }

  /**
   * Enter or leave peer standby (`PeerDaemonGuard`): while active, reads are skipped (`null`, like a
   * latched breaker) and controls throw `PeerDaemonStandbyError` without touching the router.
   */
  setPeerStandby(peerAddress: string | null): void {
    // Back from standby: the router may have been replaced while this daemon stayed off it
    if (peerAddress === null && this.#peerStandby.active) this.device.forget();
    this.#peerStandby =
      peerAddress === null
        ? { active: false, peerAddress: null, sinceIso: null }
        : { active: true, peerAddress, sinceIso: this.#peerStandby.sinceIso ?? new Date().toISOString() };
  }

  getAvoidanceState(): AvoidanceBroadcastPayload {
    return {
      active: this.#avoidanceActive,
      layer: this.#avoidanceLayer,
      stateCode: this.#avoidanceStateCode,
      sinceIso: this.#avoidanceSinceIso,
      cooldownUntilMs: this.#layer2CooldownUntilMs,
      messageZh: this.#avoidanceActive
        ? t("zh-CN", "session.mode_yielding")
        : t("zh-CN", "session.mode_idle"),
      messageEn: this.#avoidanceActive
        ? t("en", "session.mode_yielding")
        : t("en", "session.mode_idle"),
    };
  }

  /**
   * How long the task running in the queue now has run, in ms (`null`: none is running). Each task is
   * one session at most, bounded by the client's hold limit and the router's timeouts, so one that
   * runs for many minutes means the queue is stuck (`GET /api/health` answers 503 then).
   */
  busyForMs(): number | null {
    return this.#taskStartedMono === null ? null : performance.now() - this.#taskStartedMono;
  }

  getStatus(): SchedulerStatusSnapshot {
    const telemetry = this.#active().getTelemetry();
    const cb = telemetry.circuitBreaker;
    const effectiveMode: SchedulerMode = cb.tripped
      ? "circuit_tripped"
      : this.#peerStandby.active
        ? "standby_peer"
        : this.#paused()
          ? "paused"
          : this.#mode;
    return {
      mode: effectiveMode,
      running: this.#running,
      avoidance: this.getAvoidanceState(),
      peerStandby: { ...this.#peerStandby },
      circuitBreaker: publicBreakerState(cb),
      lastSessionHoldMs: telemetry.lastSessionHoldMs,
      totalSessionsCompleted: telemetry.totalSessionsCompleted,
      browserYieldCount: telemetry.browserYieldCount,
      queueDepth: this.#queue.length,
      lastError: this.#lastError,
      device: this.device.snapshot(),
      pause: this.getPauseStatus(),
    };
  }

  /**
   * An identification of the router in use (start, catch-up, or a console test of it): the stored
   * model from now on, and seen in this run.
   */
  noteIdentification(probe: DeviceProbeResult): void {
    // A console identification can precede the first poll of a replacement router.
    this.#seeModel(probe.identity.model, probe.identity.softwareVersion, hardwareSeenIn(probe));
    this.device.remember(probe.identity.model, probe.identity.softwareVersion);
    this.device.noteProbe(probe);
    // What the start-up reads found counts for the model just identified (stored with it by the caller's flush)
    const reads = this.device.readRecord;
    if (reads) this.stateStore.update({ deviceReads: reads });
  }

  /**
   * The router was identified while its device list was still empty (both started after a power cut),
   * and a later read of the list has a record to name: that completes the identification on record,
   * with no request of its own. Only for the build identified, seen by this run; it never closes a write.
   */
  #noteNicknameRow(): void {
    const { deviceProbe } = this.stateStore.getState();
    const { current, confirmed } = this.device;
    if (!deviceProbe || !confirmed || current?.model !== deviceProbe.identity.model) return;
    // Some models leave the version out of what a poll reads: only a different one counts
    const { softwareVersion } = deviceProbe.identity;
    if (softwareVersion && current.softwareVersion && current.softwareVersion !== softwareVersion) return;
    const shown = withNicknameRow(deviceProbe);
    if (!shown) return;
    this.stateStore.update({ deviceProbe: shown });
    this.device.noteShown("deviceNickname");
    void this.stateStore.flushAsync().catch(() => undefined);
  }

  /** A read of this run saw the router report its model (the 5 s poll reads `device/information`). */
  noteRouterModel(model: string | null, softwareVersion: string | null, identifier?: string, partial = false): void {
    // Successful telemetry explicitly passes an empty string on hardware
    // without an identifier. A partial poll cannot establish that fallback.
    this.#seeModel(model, softwareVersion, identifier, identifier === "" && !partial, partial);
  }

  /** Missing identifiers are inconclusive. Keep the last reading across a gap, never across routers. */
  #seeModel(model: string | null, softwareVersion: string | null, identifier = "", anonymous = false, partial = false): void {
    const hardwareChanged = !!identifier && !!this.#lastModem && identifier !== this.#lastModem;
    if (hardwareChanged) this.device.forget();
    const changed = this.device.see(model, softwareVersion);
    if (changed || hardwareChanged) {
      this.#lastModem = "";
      this.#routerEpoch += 1;
      this.#safeEmit("device:changed", this.device.snapshot());
    }
    if (identifier) {
      this.#lastModem = identifier;
      this.#anonymousRouter = null;
    }
    const current = this.device.current;
    const binding = current ? this.routerKey(current.model) : null;
    // A restart during an identifier gap must not revive the former
    // model-only scope. Store only the hash without the hardware ID.
    // If the bounded set fills, never evict a known binding to admit another.
    const known = this.stateStore.getState().identifiedRouters;
    const needsId = known.length >= MAX_IDENTIFIED_ROUTERS || (!!binding && known.includes(binding));
    // current can be the preceding router if the new one has only
    // reported an identifier so far. Only persist a pair observed together.
    if (binding && model?.trim() && identifier && !needsId) this.stateStore.update({ identifiedRouters: [...known, binding] });
    const fallback = !needsId && !this.#lastModem ? binding : null;
    if (anonymous && fallback && this.device.confirmed) this.#anonymousRouter = fallback;
    // A cached poll cannot authorize a list change during a gap. A
    // partial poll may identify a replacement but never prove that a
    // device has no identifier. Invalidate drafts across the gap too.
    const pending = !model?.trim() || (!identifier && (partial || needsId || !!this.#lastModem || (this.#identityPending && !anonymous)));
    if (pending && !this.#identityPending) this.#accessGeneration++;
    this.#identityPending = pending;
    // The historical modem is useful for detecting a replacement, but can
    // never select another router's nickname rows after a missing reading.
    this.#nicknameObservation = identifier || (fallback && fallback === this.#anonymousRouter) ? this.device.observation : -1;
  }

  /**
   * Read one section inside a session. On a router identified as a model nobody verified, a section
   * it answers without (`100002` / `100003`, or an answer FengSui's parser refuses) resolves to `null`
   * and is recorded as not on this model, instead of failing the session; transport failures still
   * fail it. A verified or not yet identified router reads exactly as before: the panels nobody
   * verified on it are read on their own (`readLanSettings`), never through here.
   */
  async readSection<T>(section: ReadSection, read: () => Promise<T>): Promise<T | null> {
    // A brand with no verified model: what it answers without is noted, not failed on
    const tolerant = this.device.unverifiedModel || !this.#connection.driver.hasVerifiedModel;
    let value: T;
    try {
      value = await read();
    } catch (err) {
      const code = tolerant ? sectionUnavailableCode(err) : undefined;
      if (code === undefined) throw err;
      this.noteRead(section, { available: false, code });
      return null;
    }
    // Kept only for a section the model's verification does not cover (or, before any identification, for the one identified next)
    this.noteRead(section, { available: true });
    return value;
  }

  /** Record what the router answered for a section, kept with the identification. */
  noteRead(section: ReadSection, outcome: { available: true } | { available: false; code: string | null }): void {
    if (!this.device.noteRead(section, outcome)) return;
    this.stateStore.update({ deviceReads: this.device.readRecord });
    void this.stateStore.flushAsync().catch(() => undefined);
  }

  /**
   * Refuse a write the gate does not let through (before any session, in the queue, and in the
   * write's session): one FengSui has no implementation of for the router, one the router lacks what
   * it needs for, and one its owner turned off. Where this run knows the model but not yet whether the
   * router has what the write needs (an identification stored before an upgrade), nothing is written
   * until the router is identified again.
   */
  #assertWritable({ action, switches }: WriteGate): void {
    const current = this.device.current;
    if (!current) return;
    const access = this.device.actionAccess(action, switches);
    if (access === "disabled") throw new DeviceWriteDisabledError(modelLabel(current.model), CONTROL_FEATURES[action]);
    if (access === "unavailable") throw new DeviceReadOnlyError(modelLabel(current.model), CONTROL_FEATURES[action]);
    if (access === "unknown" && this.device.confirmed) throw new DeviceNotIdentifiedError();
  }

  /** A write while this run has not seen the router's model: read it in the write's own session first. */
  async #confirmModel(session: RouterSession, writeGate: WriteGate): Promise<void> {
    const reported = await session.readModel();
    if (!reported) throw new DeviceNotIdentifiedError();
    // The form of its brand's interface it speaks comes with the model: what it may write goes by both
    this.device.noteVariant(reported.model, reported.variant);
    this.#seeModel(reported.model, reported.softwareVersion, reported.identifier);
    this.#assertWritable(writeGate);
  }

  isCircuitTripped(): boolean {
    return this.#active().getCircuitBreakerState().tripped;
  }

  getRecentAlerts(): ReadonlyArray<AlertEventRecord> {
    return this.stateStore.getState().recentAlerts;
  }

  /**
   * Unauthenticated `GET /api/user/state-login` (no queue, no admin slot). May run concurrently with
   * an ephemeral session; it never logs in, so it cannot disturb a human or our own session.
   */
  async probeLoginState(): Promise<CpeLoginState> {
    // A HiLink endpoint: a router of another family gets no HiLink request, not even a login-free one
    const reads = this.#connection.loginFree;
    if (reads === null) throw new CpeControlValidationError(`state-login is a Huawei (HiLink) endpoint; this router is ${ROUTER_FAMILY_LABELS[this.#family].en}`);
    // A login-free request is a request: a paused or standing-by connection sends none
    this.#assertMayAskRouter();
    return await reads.loginState();
  }

  /** Unauthenticated GET of an allowlisted login-free endpoint (see `PublicProbePath`). */
  async probePublic(apiPath: PublicProbePath): Promise<string> {
    const reads = this.#connection.loginFree;
    if (reads === null) throw new CpeControlValidationError(`${apiPath} is a Huawei (HiLink) endpoint; this router is ${ROUTER_FAMILY_LABELS[this.#family].en}`);
    this.#assertMayAskRouter();
    return await reads.get(apiPath);
  }

  /**
   * Reload credentials & reset the anti-brute-force circuit breaker after a human updates `.env`.
   * Enforces 铁律五: refuses to clear a wrong-password latch (`108006`/`108002`/`108001`) if the
   * configured password has not changed, preventing accidental exhaustion of remaining strikes to `108007`.
   * The same brand keeps its connection: new credentials clear its breaker, and what it learnt of the
   * router's login stays. `family` (when given) switches the router's family as well: another family
   * is another router, whose connection takes over between two sessions.
   */
  async reloadCredentialsAndResetBreaker(
    newPassword: string,
    newUsername?: string,
    family?: RouterFamily
  ): Promise<CircuitBreakerState> {
    const nextFamily = family === undefined ? this.#family : routerFamilyOf(family);
    const familyChanged = nextFamily !== this.#family;
    const live = this.#connection.client;
    const latched = live.getCircuitBreakerState();
    const username = newUsername ?? this.#settings.cpeUsername;
    const changed = hashCredentialsFingerprint(username, newPassword) !== live.getPasswordFingerprint();
    if (!changed && !familyChanged && latched.tripped && latched.code !== "108007") {
      throw new CpeControlValidationError(
        "Circuit breaker latched on a wrong password: save the correct router password in the console (FengSui settings → Router) instead, which clears it"
      );
    }
    if (familyChanged) {
      // Queued: a session still running is the earlier brand's, and ends (logged out) before the switch
      await this.#enqueue("high", async () => {
        await this.#afterEarlierCallers();
        // The address as it is when the switch runs: a connection saved while this waited is not undone
        this.#replaceConnection(nextFamily, { ...this.#settings, cpeUsername: newUsername ?? this.#settings.cpeUsername, cpePassword: newPassword });
        this.#routerEpoch += 1;
        this.device.forget();
        this.#lastModem = "";
        this.#safeEmit("connection:changed", { family: nextFamily });
      });
    } else {
      this.#settings = { ...this.#settings, cpeUsername: username, cpePassword: newPassword };
      // New credentials clear the breaker themselves; the same ones clear only a latch that is not a wrong password
      if (changed) live.reloadCredentials(newPassword, newUsername);
      else live.resetCircuitBreaker();
    }
    // Nothing went to the router while the breaker was open: it may have been replaced meanwhile
    if (latched.tripped) this.device.forget();
    const cb = this.#active().getCircuitBreakerState();
    this.#setMode("idle");
    this.#lastError = null;
    this.stateStore.update({ circuitBreaker: cb });
    await this.stateStore.flushAsync();
    return publicBreakerState(cb);
  }

  /**
   * Try a router connection the console was given, as one queued session of its own (so it never
   * overlaps ours) with a throwaway client: the live client, its breaker and its credentials stay
   * untouched whatever happens. One login attempt, never retried; a human on the WebUI is not kicked.
   */
  async testConnection(candidate: ConnectionCandidate, opts: { lastAttempt?: boolean } = {}): Promise<ConnectionTestResult> {
    return (await this.testConnectionDetailed(candidate, opts)).result;
  }

  /**
   * `testConnection`, plus what its session found once logged in: the same identification and
   * capability probe the daemon runs at start (`DEVICE_PROBE_PATHS`). Router error codes count in the
   * live client's tally.
   */
  async testConnectionDetailed(candidate: ConnectionCandidate, opts: { lastAttempt?: boolean } = {}): Promise<ConnectionTestOutcome> {
    const failure = (reason: Extract<ConnectionTestResult, { ok: false }>["reason"], message: string, extra: { code?: string | null; remainCount?: number | null; waitTimeSec?: number | null } = {}): ConnectionTestOutcome => ({
      result: {
        ok: false,
        reason,
        code: extra.code ?? null,
        remainCount: extra.remainCount ?? null,
        waitTimeSec: extra.waitTimeSec ?? null,
        message,
      },
      probe: null,
    });
    if (this.#peerStandby.active) return failure("standby", `another FengSui daemon (${this.#peerStandby.peerAddress ?? "?"}) manages this router`);
    const paused = (): ConnectionTestOutcome => failure("paused", "the connection to the router is paused: resume it, then test again; nothing was sent to the router");
    if (this.#paused()) return paused();
    let test: RouterConnection;
    try {
      test = routerConnection(
        routerFamilyOf(candidate.family),
        { cpeUrl: candidate.url, cpeUsername: candidate.username, cpePassword: candidate.password, fetchImpl: this.#settings.fetchImpl, certFingerprint: candidate.certFingerprint ?? null, requestTimeoutMs: this.#settings.requestTimeoutMs, respectBrowserSession: true, apiErrors: this.#settings.apiErrors, ...(this.#settings.allowPlainLogin !== undefined ? { allowPlainLogin: this.#settings.allowPlainLogin } : {}) },
        this.#sessionContext
      );
    } catch (err) {
      return failure("invalid_url", err instanceof Error ? err.message : String(err));
    }
    // One wrong password more would lock the router's logins: only a deliberate, confirmed attempt
    const remain = this.#remainingLogins ?? this.#active().getCircuitBreakerState().remainCount ?? null;
    if (remain !== null && remain <= 1 && opts.lastAttempt !== true) {
      return failure("last_attempt", "the router allows one more login attempt before it locks; confirm the password and try again deliberately", { remainCount: remain });
    }
    return await this.#enqueue("high", () => this.#trusting(candidate.url, candidate.certFingerprint ?? null, async (): Promise<ConnectionTestOutcome> => {
      // A pause that began while this test waited, or another daemon that took the router over: its turn has come, and it still sends nothing
      if (this.#peerStandby.active) return failure("standby", `another FengSui daemon (${this.#peerStandby.peerAddress ?? "?"}) manages this router`);
      if (this.#paused()) return paused();
      // A router this daemon has seen log in with SCRAM keeps to SCRAM in a test as well (the owner's
      // decision): a refused challenge then sends no legacy password, unless re-detection is allowed.
      // Another brand's driver keeps to the strongest method it has seen the same way. Only a test of
      // the same brand takes it over: another brand's router logs in its own way.
      // (A router identified as another model latches an answer to the password it cannot place: the
      // test's logins are planned with the same view of the model as the live ones.)
      if (!this.#allowLegacyLoginAfterScram && routerFamilyOf(candidate.family) === this.#family) test.rememberLogin({ loginScheme: this.#connection.knownLogin.loginScheme, eccSigned: false });
      const client = test.client;
      this.#testClient = client;
      try {
        const outcome = await test.open((session) => session.testIdentity(), { retriesOnOccupied: 0 });
        if (outcome.status === "yielded") return failure("human_logged_in", "someone is logged into the router's web page", { code: outcome.stateCode });
        this.#remainingLogins = null;
        return { result: { ok: true, holdMs: outcome.holdMs, ...outcome.value.identified }, probe: outcome.value.probe };
      } catch (err) {
        const breaker = client.getCircuitBreakerState();
        const message = err instanceof Error ? err.message : String(err);
        if (breaker.tripped && breaker.code === "108007") return failure("locked", message, { code: "108007", waitTimeSec: breaker.waitTime ?? null });
        if (breaker.tripped && breaker.code === "115002") return failure("password_change_required", message, { code: "115002" });
        // An answer to the password it could not place: it may have counted as a wrong attempt (code: the router's, if any)
        if (err instanceof CpeApiError && err.latchesBreaker) return failure("unconfirmed_login", message, { code: err.code === LOGIN_UNCONFIRMED_CODE ? null : err.code });
        if (breaker.tripped) {
          this.#remainingLogins = breaker.remainCount ?? this.#remainingLogins;
          return failure("wrong_password", message, { code: breaker.code, remainCount: breaker.remainCount ?? null });
        }
        // A login that could not be settled, whatever the brand: the router answered, and no password went out
        if (err instanceof LoginMethodError) return failure(err.refusesKnownMethod ? "scram_refused" : "unsupported_login", message, { code: err.refusalCode });
        if (err instanceof CpeApiError) return failure("router_error", message, { code: err.code });
        return failure("unreachable", message);
      } finally {
        this.#testClient = null;
      }
    }));
  }

  /**
   * Tell the family of the router at `url` from what it answers without a login (`detectRouterFamily`):
   * one queued step of its own, so it never overlaps a session. No password and no session are
   * involved; the live connection stays untouched. The console asks this when its owner leaves the
   * brand to FengSui; the daemon never does on its own.
   */
  async detectFamily(url: string, certFingerprint: string | null = null): Promise<RouterFamily | Extract<ConnectionTestResult, { ok: false }>> {
    const failure = (reason: "standby" | "paused" | "invalid_url" | "unknown_brand", message: string): Extract<ConnectionTestResult, { ok: false }> => ({ ok: false, reason, code: null, remainCount: null, waitTimeSec: null, message });
    if (this.#peerStandby.active) return failure("standby", `another FengSui daemon (${this.#peerStandby.peerAddress ?? "?"}) manages this router`);
    const paused = (): Extract<ConnectionTestResult, { ok: false }> => failure("paused", "the connection to the router is paused: resume it, then try again; nothing was sent to the router");
    if (this.#paused()) return paused();
    return await this.#enqueue("high", () =>
      this.#trusting(url, certFingerprint, async () => {
        // As a connection test: on standby or paused by the time its turn came, it asks the router nothing
        if (this.#peerStandby.active) return failure("standby", `another FengSui daemon (${this.#peerStandby.peerAddress ?? "?"}) manages this router`);
        if (this.#paused()) return paused();
        try {
          const family = await detectRouterFamily({ cpeUrl: url, fetchImpl: this.#settings.fetchImpl, requestTimeoutMs: this.#settings.requestTimeoutMs });
          return family ?? failure("unknown_brand", "the router answered none of the brands FengSui knows; nothing was sent to it but login-free requests");
        } catch (err) {
          return failure("invalid_url", err instanceof Error ? err.message : String(err));
        }
      })
    );
  }

  /** Run one step of a connection test with the candidate's own trust in its certificate (`CertificateTrust.during`). */
  #trusting<T>(url: string, certFingerprint: string | null, run: () => Promise<T>): Promise<T> {
    const trust = this.#settings.certificateTrust;
    if (!trust) return run();
    let target: string;
    try {
      target = normalizeCpeUrl(url);
    } catch {
      // An address the test will refuse by itself
      return run();
    }
    return trust.during(target, certFingerprint, run);
  }

  /**
   * The certificate the router at `url` presents, for its owner to look at before trusting it: a TLS
   * handshake of its own step in the queue, no request, no password. `null`: not an HTTPS address, no
   * handshake, or a build that cannot look (the live demo).
   */
  async routerCertificate(url: string): Promise<RouterCertificate | null> {
    if (!this.#settings.peekCertificate || this.#peerStandby.active || this.#paused()) return null;
    let target: string;
    try {
      target = normalizeCpeUrl(url);
    } catch {
      return null;
    }
    // No handshake either once a pause or a standby began while this look waited
    return await this.#enqueue("high", async () => (this.#paused() || this.#peerStandby.active ? null : await presentedCertificate(this.#settings, target)));
  }

  /** Router error codes per endpoint since start, connection tests included (the device report). */
  apiErrorSnapshot(): ApiErrorSnapshot {
    return this.#settings.apiErrors.snapshot();
  }

  /**
   * Switch to a connection `testConnection` just proved, with a clear breaker. `loginScheme` is how
   * that test logged in: a SCRAM router then never gets a legacy password. The same brand keeps its
   * connection, pointed at the proved router; another brand gets a connection of its own.
   */
  async applyConnection(candidate: ConnectionCandidate, opts: { loginScheme?: LoginScheme | null } = {}): Promise<CircuitBreakerState> {
    return await this.#enqueue("high", async () => {
      await this.#afterEarlierCallers();
      const family = routerFamilyOf(candidate.family);
      const target = { cpeUrl: candidate.url, cpeUsername: candidate.username, cpePassword: candidate.password };
      const certFingerprint = candidate.certFingerprint ?? null;
      const loginScheme = opts.loginScheme ?? null;
      // Another brand or another address is another router; the same ones with new credentials are not
      const anotherRouter = family !== this.#family || !sameAddress(this.#settings.cpeUrl, target.cpeUrl);
      if (family === this.#family) {
        this.#connection.reconfigure(target, loginScheme);
        this.#settings = { ...this.#settings, ...target, certFingerprint };
      } else {
        // The family the console chose with the connection: its driver takes over from here
        this.#replaceConnection(family, { ...this.#settings, ...target, certFingerprint }, { loginScheme, eccSigned: false });
      }
      // From here the router is the one this certificate was trusted for (or none was)
      this.#settings.certificateTrust?.use(this.#settings.cpeUrl, certFingerprint);
      // Possibly another router: its model is confirmed again before the next write
      this.device.forget();
      this.#remainingLogins = null;
      const cb = this.#active().getCircuitBreakerState();
      this.#setMode("idle");
      this.#lastError = null;
      this.stateStore.update({ circuitBreaker: cb });
      if (anotherRouter) {
        this.#routerEpoch += 1;
        this.#lastModem = "";
        this.#safeEmit("connection:changed", { family });
      }
      await this.stateStore.flushAsync().catch(() => undefined);
      return publicBreakerState(cb);
    });
  }

  /**
   * Let whoever asked for the work that just ended act on its result before a switch of the
   * connection goes on. A write that applied hands what it changed to self-healing's watch right
   * after its session, as its caller resumes; a switch waiting behind that write would otherwise run
   * first, find nothing watched, and leave a watch of the earlier router's change open on the new one.
   */
  async #afterEarlierCallers(): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  /**
   * Another brand's connection takes over (only between two sessions: the queue runs this). Built
   * before anything changes, so an address it refuses leaves the connection in use as it was; its
   * breaker is clear, its counters and what it knows of the router's login start from nothing, or
   * from `known`.
   */
  #replaceConnection(family: RouterFamily, settings: ConnectionSettings, known?: KnownLogin): void {
    const connection = routerConnection(family, settings, this.#sessionContext);
    if (known) connection.rememberLogin(known);
    this.#settings = settings;
    this.#family = family;
    this.device.setFamily(family);
    this.#connection = connection;
  }

  /**
   * Run a read-only session on the connection in use through the shared queue with breaker,
   * browser-avoidance and Layer-2 cooldown semantics. Resolves `null` when the session was skipped
   * (breaker latched, Layer-2 quiet window) or yielded to a human administrator.
   */
  read<T>(fn: (session: RouterSession) => Promise<T>, opts: { priority?: SchedulerPriority; ignoreCooldown?: boolean | undefined } = {}): Promise<T | null> {
    return this.#executeSessionRead((run) => this.#connection.open(run), fn, opts);
  }

  /**
   * One read session on the connection's client, through the shared queue with breaker,
   * browser-avoidance and Layer-2 cooldown semantics (`read`'s contract).
   */
  #executeSessionRead<S, T>(
    open: (fn: (session: S) => Promise<T>) => Promise<SessionExecutionOutcome<T>>,
    fn: (session: S) => Promise<T>,
    opts: { priority?: SchedulerPriority; ignoreCooldown?: boolean }
  ): Promise<T | null> {
    const ignoreCooldown = opts.ignoreCooldown === true;
    if (!this.#active().configured) return Promise.resolve(null);
    // Paused: no session is opened, so a read is skipped before it is queued, and once more when its turn comes
    if (this.#paused()) return Promise.resolve(null);
    return this.#enqueue(opts.priority ?? "normal", async () => {
      if (this.#active().getCircuitBreakerState().tripped) {
        this.#setMode("circuit_tripped");
        return null;
      }
      if (this.#peerStandby.active || this.#paused()) return null;

      // Layer-2 anti-flapping quiet window (monotonic clock immune to NTP steps)
      if (
        !ignoreCooldown &&
        this.#avoidanceActive &&
        this.#avoidanceLayer === 2 &&
        this.#layer2CooldownUntilMono !== null &&
        performance.now() < this.#layer2CooldownUntilMono
      ) {
        return null;
      }

      const wasTripped = this.#active().getCircuitBreakerState().tripped;
      this.#setMode("polling");
      try {
        const outcome = await open(fn);
        if (outcome.status === "yielded") {
          this.#enterAvoidance(outcome.layer, outcome.stateCode);
          return null;
        }
        this.#clearAvoidanceIfActive();
        this.#setMode("idle");
        this.#lastError = null;
        this.#safeEmit("read:finished", true);
        return outcome.value;
      } catch (err) {
        this.#safeEmit("read:finished", false);
        return await this.#handleExecutionError(err, wasTripped);
      }
    });
  }

  /**
   * Execute a high-priority control mutation on the connection in use and broadcast `control:applied`.
   * Never hijacks an active human browser session: if a human is logged into the router's page,
   * throws `BrowserSessionYieldedError` (`409 Conflict`) immediately instead of queuing a delayed
   * surprise mutation. Writes are never replayed (`retriesOnOccupied: 0`). A summary function that
   * returns `null` (the session decided not to write) suppresses the broadcast. On a brand with no
   * verified model every write is experimental: what it sent (command names) and its read-back are
   * recorded, and a mismatch alerts. `switches`: the security switches the write is about (one nobody
   * verified makes all of it experimental).
   */
  async control<T>(actionName: ControlAction, fn: (session: RouterSession, write: WriteContext) => Promise<T>, summary?: ControlSummary | ((value: T) => ControlSummary | null), purpose?: "restoreBands", switches?: ReadonlyArray<SecuritySwitch>): Promise<T> {
    const actor = currentActor();
    try {
      // Keep the rollback's audit name. A watched band setting requires the band switch at
      // all three gates, even when the cell switch would allow an unlock.
      const gateAction = actionName === "auto_unlock_rf_locks" && purpose === "restoreBands" ? "lock_band" : actionName;
      return await this.#runControl(actor, actionName, { action: gateAction, ...(switches ? { switches } : {}) }, fn, summary);
    } catch (err) {
      this.#audit(actor, actionName, isRefusal(err) ? "refused" : "failed", err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  /** A write no form of the router's interface has: refused and audited, with nothing queued and no session. */
  async refuse(actionName: ControlAction): Promise<never> {
    const actor = currentActor();
    const err = new DeviceReadOnlyError(modelLabel(this.device.current?.model ?? ROUTER_FAMILY_LABELS[this.#family].en), CONTROL_FEATURES[actionName]);
    this.#audit(actor, actionName, "refused", err.message);
    throw err;
  }

  #audit(actor: AuditActor, action: string, outcome: AuditOutcome, detail: string | null): void {
    this.#safeEmit("control:audit", { actor, action, outcome, detail } satisfies ControlAuditEvent);
  }

  async #runControl<T>(
    actor: AuditActor,
    actionName: ControlAction,
    writeGate: WriteGate,
    fn: (session: RouterSession, write: WriteContext) => Promise<T>,
    summary?: ControlSummary | ((value: T) => ControlSummary | null)
  ): Promise<T> {
    const connection = this.#connection;
    if (!connection.client.configured) throw new CpeNotConfiguredError();
    const feature = CONTROL_FEATURES[actionName];
    return await this.#runGatedControl(actor, actionName, writeGate, feature, summary, this.#routerEpoch, (gate) =>
      connection.open(
        async (session) => {
          // A read that ended just before this session notes the model it saw only after the
          // queue's look, so look again here, right before the write
          if (this.device.confirmed) this.#assertWritable(writeGate);
          else await this.#confirmModel(session, writeGate);
          // A brand with no verified model writes experimentally on every model (no LTE band list to go by)
          const verified = connection.driver.hasVerifiedModel;
          const related = new Set<WriteFeature>();
          const verify = () => {
            const device = this.device.current;
            if (!device || !this.device.confirmed) throw new DeviceNotIdentifiedError();
            this.#assertWritable(writeGate);
            for (const other of related) {
              const access = this.device.writeAccess(other);
              if (access === "disabled") throw new DeviceWriteDisabledError(modelLabel(device.model), other);
              if (access === "unknown") throw new DeviceNotIdentifiedError();
              if (access !== "allowed" && access !== "experimental") throw new DeviceReadOnlyError(modelLabel(device.model), other);
            }
          };
          const write: WriteContext = {
            generic: verified ? this.device.writesGeneric(writeGate.action) : true, lteBands: verified ? this.device.experimentalLteBands : null,
            check: newWriteCheck(), requireFeature: feature => related.add(feature), verify,
            forms: { known: kind => this.#knownForm(kind), took: (kind, form) => this.#noteForm(kind, form) },
            recheck: () => {
              try { verify(); }
              catch (error) {
                if (error instanceof DeviceReadOnlyError || error instanceof DeviceNotIdentifiedError) throw new PartialControlError(error);
                throw error;
              }
            },
          };
          gate.write = write;
          if (!write.generic) return await fn(session, write);
          return await session.guardWrite(write, verify, () => fn(session, write));
        },
        { retriesOnOccupied: 0, ...(CONTROL_HOLD_MS[actionName] === undefined ? {} : { maxHoldMs: CONTROL_HOLD_MS[actionName] }) }
      )
    );
  }

  /**
   * The write gate, the queue and the bookkeeping around one control session, whichever client
   * opens it (`open` runs the session once the queue reaches it and fills `gate.write` once the
   * gate let the write through in that session). `epoch` is the router the write was asked of: when
   * the connection points at another one by the time the queue reaches the write (another brand, or
   * the same brand at another address), it is dropped.
   */
  async #runGatedControl<T>(
    actor: AuditActor,
    actionName: ControlAction,
    writeGate: WriteGate,
    feature: WriteFeature,
    summary: ControlSummary | ((value: T) => ControlSummary | null) | undefined,
    epoch: number,
    open: (gate: { write: WriteContext | null }) => Promise<SessionExecutionOutcome<T>>
  ): Promise<T> {
    // The write gate: a router whose model does not allow this write gets no session at all
    this.#assertWritable(writeGate);
    // A paused connection takes no write, neither now nor when a waiting one's turn comes
    this.#assertNotPaused();
    return await this.#enqueue("high", async () => {
      if (this.#peerStandby.active) throw new PeerDaemonStandbyError(this.#peerStandby.peerAddress);
      this.#assertNotPaused();
      // The connection was pointed at another router while this write waited (another brand, or another address):
      // it was checked against the earlier router and meant for it, so it goes to neither. The same router saved
      // again (new credentials) is still the one it was asked of: the write confirms its model first
      if (this.#routerEpoch !== epoch) throw new ConnectionChangedError();
      // The model may have changed while this write waited
      this.#assertWritable(writeGate);
      const wasTripped = this.#active().getCircuitBreakerState().tripped;
      /** Set once the gate let this write through in its session: which implementation applies. */
      const gate: { write: WriteContext | null } = { write: null };
      // From here to its end the write is in its session: no pause begins over it
      this.#writesInSession += 1;
      try {
        const outcome = await open(gate);
        if (outcome.status === "yielded") {
          this.#enterAvoidance(outcome.layer, outcome.stateCode);
          throw new BrowserSessionYieldedError();
        }
        this.#clearAvoidanceIfActive();
        this.#setMode("idle");
        this.#lastError = null;

        // A write that reads itself back and sent something: recorded, its read-back said, a mismatch alerted.
        // Every experimental write does, on any model, and so does what was verified on the H168-383 later (its cellular settings,
        // the firewall list, device names and LAN writes) and Wi-Fi 7, whose earlier form it accepted without effect; its other verified writes leave the check empty
        const checked = gate.write && gate.write.check.endpoints.length > 0 ? gate.write : null;
        const record = checked ? this.#recordGenericWrite(actionName, feature, checked.check, "applied", null) : null;

        const resolvedSummary = typeof summary === "function" ? summary(outcome.value) : summary;
        if (resolvedSummary === null) return outcome.value;
        const doubtful = record !== null && (record.readback === "mismatch" || record.readback === "unknown");
        // A verified write says only what was read back; that a write leaves nothing to read is news for an experimental one
        const said = record !== null && (checked?.generic === true || doubtful || record.readback === "match");
        const suffix = record && said ? readbackSuffix(record, this.device.actionAccess(actionName, writeGate.switches) !== "allowed") : { zh: "", en: "" };
        const appliedEvent: ControlAppliedEvent = {
          action: actionName,
          tsIso: resolvedSummary?.lockState?.updatedAtIso ?? new Date().toISOString(),
          summaryZh: `${resolvedSummary?.zh ?? actionName}${suffix.zh}`,
          summaryEn: `${resolvedSummary?.en ?? actionName}${suffix.en}`,
          lockState: resolvedSummary?.lockState,
          ...(resolvedSummary?.widensOnly ? { widensOnly: true as const } : {}),
          ...(resolvedSummary?.wanIntent ? { wanIntent: resolvedSummary.wanIntent } : {}),
          ...(checked && (checked.generic || doubtful) ? { check: { ...checked.check, endpoints: [...checked.check.endpoints] } } : {}),
        };
        this.#safeEmit("control:applied", appliedEvent);
        this.#audit(actor, actionName, "applied", appliedEvent.summaryEn);
        return outcome.value;
      } catch (err) {
        // Such a write that failed in its session: what it tried and the router's code are recorded
        const tried = gate.write;
        if (tried && !(err instanceof DeviceReadOnlyError || err instanceof DeviceNotIdentifiedError) &&
            (tried.check.endpoints.length > 0 || (tried.generic && err instanceof CpeApiError))) {
          // A confirmed mismatch can itself be the reason an automatic rollback failed.
          const check: WriteCheck = err instanceof PartialRollbackConflict && tried.check.readback === "mismatch"
            ? tried.check : { ...tried.check, readback: "none", reason: null };
          this.#recordGenericWrite(actionName, feature, check, "failed", err instanceof CpeApiError ? err.code : null);
        }
        if (err instanceof BrowserSessionYieldedError) {
          throw err;
        }
        // Refused by the write gate in a session that logged in and read fine
        if (err instanceof DeviceReadOnlyError || err instanceof DeviceNotIdentifiedError || err instanceof PartialControlError) {
          this.#clearAvoidanceIfActive();
          this.#setMode("idle");
          throw err;
        }
        // The stop cut the session short after the gate let the write through: it may have reached the router
        if (err instanceof SchedulerStoppedError && gate.write !== null) {
          if (this.#mode === "polling") this.#setMode("idle");
          throw new SchedulerStoppedError(true);
        }
        return await this.#handleExecutionError(err, wasTripped);
      } finally {
        this.#writesInSession -= 1;
      }
    });
  }

  /** The writes kept that read themselves back, on any model, oldest first (`keptWrites`; the device report's "recent write results"). */
  get genericWrites(): WriteResultRecord[] {
    return this.stateStore.getState().genericWrites.map((r) => ({ ...r, endpoints: [...r.endpoints], ...(r.forms ? { forms: r.forms.map((a) => ({ ...a })) } : {}) }));
  }

  /** The model a written form is remembered for: the one this run saw, or `null` before it saw one. */
  get #formModel(): string | null {
    const model = modelLabel(this.device.current?.model ?? "?");
    return model === "?" ? null : model;
  }

  /** The written form that took on this model for a write with several on record (`WriteContext.forms`). */
  #knownForm(kind: string): string | null {
    const model = this.#formModel;
    return this.stateStore.getState().knownWriteForms.find((k) => k.model === model && k.kind === kind)?.form ?? null;
  }

  /** Remember the form that took, so the next such write to this model starts with it. */
  #noteForm(kind: string, form: string): void {
    const model = this.#formModel;
    if (model === null || this.#knownForm(kind) === form) return;
    this.stateStore.update({ knownWriteForms: withKnownForm(this.stateStore.getState().knownWriteForms, { model, kind, form }) });
    void this.stateStore.flushAsync().catch(() => undefined);
  }

  /**
   * Keep such a write's result (endpoints, code, read-back; never a value), alert on a mismatch,
   * watch a redial or reboot. Only a code that is a router code is kept: the router's text in its
   * place would reach the device report.
   */
  #recordGenericWrite(action: ControlAction, feature: WriteFeature, check: WriteCheck, outcome: WriteResultRecord["outcome"], code: string | null): WriteResultRecord {
    const nowMs = Date.now();
    const record: WriteResultRecord = {
      id: crypto.randomUUID(),
      atIso: new Date(nowMs).toISOString(),
      action,
      feature,
      model: modelLabel(this.device.current?.model ?? "?"),
      endpoints: [...check.endpoints],
      outcome,
      code: isRouterErrorCode(code) ? code : null,
      readback: check.readback,
      reason: check.reason,
      ...(check.forms && check.forms.length > 0 ? { forms: check.forms.map((a) => ({ ...a })) } : {}),
    };
    this.#storeWrites([...this.stateStore.getState().genericWrites, record]);
    if (record.readback === "pending") this.#pendingRestarts.set(record.id, { kind: feature === "reboot" ? "reboot" : "reconnect", requestedAtMs: nowMs });
    if (record.readback === "mismatch") this.#raiseMismatch(record);
    return record;
  }

  #storeWrites(records: ReadonlyArray<WriteResultRecord>): void {
    const kept = keptWrites(records);
    for (const record of records) if (!kept.includes(record)) this.#safeEmit("write:retired", record);
    for (const id of this.#pendingRestarts.keys()) if (!kept.some((r) => r.id === id)) this.#pendingRestarts.delete(id);
    this.stateStore.update({ genericWrites: kept });
    void this.stateStore.flushAsync().catch(() => undefined);
  }

  /** Which write, on which model and why: never the value written, as alerts also go out by Telegram and webhook. */
  #raiseMismatch(record: Pick<WriteResultRecord, "action" | "model" | "reason">): void {
    const params = (locale: "zh-CN" | "en") => ({ action: record.action, model: record.model, reason: t(locale, readbackReasonKey(record.reason ?? "differs")) });
    this.raiseAlert({
      severity: "warning",
      code: "WRITE_READBACK_MISMATCH",
      messageZh: t("zh-CN", "alerts.write_readback_mismatch", params("zh-CN")),
      messageEn: t("en", "alerts.write_readback_mismatch", params("en")),
    });
  }

  /**
   * A poll that follows a generic redial or reboot: done once the connection (redial) or the uptime
   * (reboot; the connection when the router names no uptime) started after it; a router still running
   * past the grace period did not do it (an alert); with no poll able to tell by the deadline, unknown.
   * A counter at 0 tells nothing: it is also how traffic statistics without `CurrentConnectTime` read.
   */
  notePollForWrites(snapshot: GlobalTelemetrySnapshot): void {
    if (this.#pendingRestarts.size === 0) return;
    const decided = new Map<string, Pick<WriteResultRecord, "readback" | "reason">>();
    for (const [id, pending] of this.#pendingRestarts) {
      const elapsedMs = snapshot.capturedAtMs - pending.requestedAtMs;
      if (elapsedMs <= 0) continue;
      const connected = snapshot.device.connectionStatus === "901";
      const connectTime = snapshot.traffic.sessionConnectTimeSec;
      const connectAge = snapshot.unavailable?.includes("traffic") || !connected || connectTime <= 0 ? null : connectTime;
      const age = pending.kind === "reboot" && snapshot.device.uptimeSec > 0 ? snapshot.device.uptimeSec : connectAge;
      if (age !== null && age <= elapsedMs / 1000 + RESTART_SLACK_SEC) decided.set(id, { readback: "match", reason: null });
      else if (age !== null && elapsedMs >= RESTART_GRACE_MS) decided.set(id, { readback: "mismatch", reason: "no_restart" });
      else if (elapsedMs >= RESTART_DEADLINE_MS) decided.set(id, { readback: "unknown", reason: "no_evidence" });
    }
    if (decided.size === 0) return;
    for (const id of decided.keys()) this.#pendingRestarts.delete(id);
    const records = this.stateStore.getState().genericWrites.map((r) => {
      const result = decided.get(r.id);
      return result ? { ...r, ...result } : r;
    });
    this.#storeWrites(records);
    for (const r of records) if (decided.get(r.id)?.readback === "mismatch") this.#raiseMismatch(r);
  }

  /**
   * Record an alert in the encrypted state (bounded history), persist it, and push it to
   * `alert` listeners (SSE, Telegram, webhooks).
   */
  raiseAlert(alert: Omit<AlertEventRecord, "id" | "tsIso">): AlertEventRecord {
    const record = this.stateStore.appendAlert(alert);
    void this.stateStore.flushAsync().catch(() => undefined);
    this.#safeEmit("alert", record);
    return record;
  }

  /**
   * Set the mode, and say in the log when the router becomes unreachable, reachable again, trips the
   * breaker or yields to a browser: `polling`, which every session passes through, is left out, so a
   * line is written only when the state settles on another mode, never once a poll.
   */
  #setMode(mode: SchedulerMode): void {
    this.#mode = mode;
    if (mode === "polling" || mode === this.#loggedMode) return;
    const from = this.#loggedMode;
    this.#loggedMode = mode;
    const why = mode === "cpe_unreachable" && this.#lastError ? `: ${this.#lastError}` : "";
    try {
      this.#log(`[fengsui] Router connection ${from} -> ${mode}${why}`);
    } catch {
      // A log that cannot be written changes nothing
    }
  }

  #safeEmit(event: string, payload: unknown): void {
    // Each listener on its own: one that throws (the event stream attaches first) must not hide the event from
    // the ones after it, such as self-healing's lock watch or the notification hub. Raw listeners keep `once` working.
    for (const listener of this.rawListeners(event)) {
      try {
        Reflect.apply(listener, this, [payload]);
      } catch (listenerErr) {
        this.#lastError = `"${event}" listener failed: ${
          listenerErr instanceof Error ? listenerErr.message : String(listenerErr)
        }`;
        this.#listenerFailures.report(event, listenerErr);
      }
    }
  }

  #enqueue<T>(priority: SchedulerPriority, execute: () => Promise<T>): Promise<T> {
    if (this.#connection.client.insideSession) {
      return Promise.reject(new ReentrantCpeSessionError());
    }
    if (this.#stopping) {
      return Promise.reject(new SchedulerStoppedError());
    }
    // Reads (normal, low) and the rest (writes and their rollbacks, connection tests and switches: high) each have
    // `maxQueueDepth` places, so reads can never fill the queue against a write or the way back a lock may need
    const high = priority === "high";
    if (this.#queue.filter((task) => (task.priority === "high") === high).length >= this.maxQueueDepth) {
      return Promise.reject(new SchedulerQueueFullError(this.maxQueueDepth));
    }
    return new Promise<T>((resolve, reject) => {
      const task: QueuedTask<T> = { priority, execute, resolve, reject };
      this.#queue.push(task as QueuedTask<unknown>);
      // Array.prototype.sort is guaranteed stable in ES2019+, preserving exact FIFO order per priority
      this.#queue.sort((a, b) => PRIORITY_WEIGHT[a.priority] - PRIORITY_WEIGHT[b.priority]);
      void this.#drainQueue();
    });
  }

  async #drainQueue(): Promise<void> {
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (this.#queue.length > 0) {
        const next = this.#queue.shift()!;
        this.#taskStartedMono = performance.now();
        try {
          const val = await next.execute();
          next.resolve(val);
        } catch (err) {
          next.reject(err);
        } finally {
          this.#taskStartedMono = null;
        }
        this.#recordLoginScheme();
      }
    } finally {
      this.#draining = false;
    }
  }

  /**
   * Persist how the live connection logs in, and whether its router signs its encryption key, once a session
   * or a saved connection changed either. Connection tests use a throwaway connection, so one that is not
   * saved never moves them (R1-13).
   */
  #recordLoginScheme(): void {
    if (!this.#initialized) return;
    const { loginScheme, eccSigned } = this.#connection.knownLogin;
    const stored = this.stateStore.getState();
    if (loginScheme === stored.knownLoginScheme && eccSigned === stored.eccSigned) return;
    this.stateStore.update({ knownLoginScheme: loginScheme, eccSigned });
    void this.stateStore.flushAsync().catch(() => undefined);
  }

  #enterAvoidance(layer: 1 | 2, stateCode: string): void {
    this.#safeEmit("session:yielded", layer);
    const nowMs = Date.now();
    if (layer === 2) {
      this.#consecutiveLayer2Yields += 1;
      const expDelay = Math.min(
        this.layer2MaxBackoffMs,
        this.layer2InitialBackoffMs * 2 ** (this.#consecutiveLayer2Yields - 1)
      );
      const jitter = Math.round(expDelay * 0.05);
      const cooldownSpan = expDelay + jitter;
      this.#layer2CooldownUntilMs = nowMs + cooldownSpan;
      this.#layer2CooldownUntilMono = performance.now() + cooldownSpan;
      // The reads leave the router alone for that long: it may be replaced meanwhile
      this.device.forget();
    }

    const wasActive = this.#avoidanceActive;
    this.#avoidanceActive = true;
    this.#avoidanceLayer = layer;
    this.#avoidanceStateCode = stateCode;
    this.#setMode("yielding_browser");

    if (!wasActive) {
      this.#avoidanceSinceIso = new Date(nowMs).toISOString();
      const payload = this.getAvoidanceState();
      this.#safeEmit("session:avoidance", payload);
    }
  }

  #clearAvoidanceIfActive(): void {
    const wasActive = this.#avoidanceActive;
    this.#avoidanceActive = false;
    this.#avoidanceLayer = null;
    this.#avoidanceStateCode = null;
    this.#avoidanceSinceIso = null;
    this.#layer2CooldownUntilMs = null;
    this.#layer2CooldownUntilMono = null;
    this.#consecutiveLayer2Yields = 0;

    if (wasActive) {
      const resumedPayload: AvoidanceBroadcastPayload = {
        active: false,
        layer: null,
        stateCode: "-1",
        sinceIso: null,
        cooldownUntilMs: null,
        messageZh: t("zh-CN", "session.mode_resumed"),
        messageEn: t("en", "session.mode_resumed"),
      };
      this.#safeEmit("session:avoidance", resumedPayload);
    }
  }

  async #handleExecutionError(err: unknown, wasTripped: boolean): Promise<never> {
    // Cancelled by stop(): says nothing about the router's health
    if (err instanceof SchedulerStoppedError) {
      if (this.#mode === "polling") this.#setMode("idle");
      throw err;
    }
    this.#lastError = err instanceof Error ? err.message : String(err);
    const cb = this.#active().getCircuitBreakerState();
    if (cb.tripped) {
      this.#setMode("circuit_tripped");
      if (!wasTripped) {
        const code = cb.code ?? "unknown";
        this.stateStore.update({ circuitBreaker: cb });
        const alert = this.stateStore.appendAlert({
          severity: "critical",
          code: `CIRCUIT_${code}`,
          messageZh: t("zh-CN", "session.mode_circuit_tripped", { code }),
          messageEn: t("en", "session.mode_circuit_tripped", { code }),
        });
        await this.stateStore.flushAsync().catch(() => undefined);
        this.#safeEmit("alert", alert);
      }
      throw new CircuitBreakerOpenError(publicBreakerState(cb));
    }

    // A CPE error code or rejected input means the router answered, and so does a login whose method could not
    // be settled (no password went out); only transport failures mean unreachable, and a router that refuses the
    // method it logged in by before: nothing gets in until the owner acts, so it alerts
    const answered = err instanceof CpeApiError || err instanceof CpeControlValidationError || (err instanceof LoginMethodError && !err.refusesKnownMethod);
    this.#setMode(answered ? "idle" : "cpe_unreachable");
    // Out of sight, the router may be replaced: its model is confirmed again before the next write
    // (an answer FengSui could not read still came from the router that is there)
    const sawRouter = err instanceof CpeAnswerFormatError || err instanceof CpeEncryptionUnavailableError;
    if (!answered && !sawRouter) this.device.forget();
    throw err;
  }
}

/** Whether two router addresses are the same origin (an address FengSui cannot read equals none). */
function sameAddress(a: string, b: string): boolean {
  try {
    return normalizeCpeUrl(a) === normalizeCpeUrl(b);
  } catch {
    return false;
  }
}

function readbackReasonKey(reason: NonNullable<WriteResultRecord["reason"]>): I18nKey {
  return `readback.${reason}`;
}

/**
 * A write the scheduler refused before any session, so nothing of it reached the router (audited as
 * `refused`, not `failed`). Whoever keeps count of what went out (a send limit, a retry budget) asks
 * this, so a refusal added here is not charged anywhere.
 */
export function isRefusal(err: unknown): boolean {
  return (
    err instanceof BrowserSessionYieldedError ||
    err instanceof DeviceReadOnlyError ||
    err instanceof DeviceNotIdentifiedError ||
    err instanceof PeerDaemonStandbyError ||
    err instanceof ConnectionChangedError ||
    err instanceof ConnectionPausedError ||
    err instanceof CircuitBreakerOpenError ||
    err instanceof CpeNotConfiguredError ||
    err instanceof SchedulerQueueFullError ||
    // A stop that cut a write short in its session is not one: its request may have gone out
    (err instanceof SchedulerStoppedError && !err.interrupted)
  );
}

/**
 * The written forms a write went through, for its owner: each form's name, what reading back showed and
 * the router's code. Empty for a write with one form.
 */
function formsTried(locale: "zh-CN" | "en", attempts: ReadonlyArray<WriteFormAttempt> | undefined): string {
  if (!attempts || attempts.length === 0) return "";
  const forms = attempts
    .map((a) => t(locale, a.code === null ? "controls.form_attempt" : "controls.form_attempt_code", {
      form: a.form === RESTORE_FORM ? t(locale, "controls.form_restore") : a.form,
      result: t(locale, `form_result.${a.result}`),
      code: a.code ?? "",
    }))
    .join(t(locale, "controls.form_separator"));
  return t(locale, "controls.forms_tried", { forms });
}

/** The same generic protocol carries both verified and experimental writes. */
function readbackSuffix(record: Pick<WriteCheck, "readback" | "reason" | "forms">, experimental: boolean): { zh: string; en: string } {
  const say = (locale: "zh-CN" | "en"): string => `${readbackSaid(record, experimental, locale)}${formsTried(locale, record.forms)}`;
  return { zh: say("zh-CN"), en: say("en") };
}

function readbackSaid(record: Pick<WriteCheck, "readback" | "reason">, experimental: boolean, locale: "zh-CN" | "en"): string {
  const prefix = experimental ? t(locale, "controls.experimental_prefix") : "";
  const reason = record.reason ? t(locale, readbackReasonKey(record.reason)) : "";
  if (record.readback === "match") return t(locale, "controls.experimental_match", { prefix });
  if (record.readback === "mismatch") return t(locale, "controls.experimental_mismatch", { prefix, reason });
  if (record.readback === "pending") return t(locale, "controls.experimental_pending", { prefix });
  // A write the router took that leaves nothing to read back (a search for networks, an answered USSD code)
  if (record.readback === "accepted") return t(locale, "controls.experimental_accepted", { prefix });
  // A write that shows nothing either way (a PIN the card refused)
  if (record.readback === "none") return experimental ? t(locale, "controls.experimental_none") : "";
  return t(locale, "controls.experimental_unknown", { prefix, reason });
}
