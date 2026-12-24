/**
 * REST and SSE payload types of `docs/dev/api.md`, composed from the domain types the
 * daemon already produces. The HTTP routes check their response bodies against these types
 * (`satisfies`), and the web dashboard imports the same declarations, so a field renamed on one side
 * fails to compile on the other. Type-only module: it emits nothing at runtime.
 */
import type { LanSettings, LanResult } from "./lan-settings.ts";
import type { OidcEndpointKind, SignInProblem } from "./sign-in.ts";
import type { AccessControlSnapshot, TimeRulesState } from "./access-control.ts";
import type { MacFilterEntry, TimeRule, TimeRuleInput, WifiFilterMode, WifiFilterPolicy, WifiMacFilterState } from "./access-plan.ts";
import type { AlertEventRecord } from "./state-store.ts";
import type {
  ApnAuthMode,
  ApnIpType,
  ApnView,
  CellularSettingsSnapshot,
  DataLimitSetting,
  NetworkMode,
  OperatorChoice,
  OperatorRat,
  OperatorSelection,
  SimPinOutcome,
  SimSlotRef,
  UssdAnswer,
  FiveGMode,
} from "./cellular.ts";
import type { BehaviourReport } from "./behaviour-settings.ts";
import type { TokenPermission } from "./console-policy.ts";
import type { RouterFamily } from "./router-family.ts";
import type { BuildInfo } from "./version.ts";
import type {
  AntennaModeName,
  FirewallSwitchState,
  GlobalTelemetrySnapshot,
  LockVerification,
  NeighborScanSnapshot,
  PersistedLockState,
  RouterSettingsSnapshot,
  TerminalTopologySnapshot,
} from "./cpe-domain.ts";
import type { SpeedTickPayload } from "./cpe-monitor.ts";
import type { ChannelDeliveryStats } from "./notify/hub.ts";
import type { AuditEntry } from "./audit-log.ts";
import type { DeviceSupportRow } from "./device-catalog.ts";
import type {
  ApiErrorSnapshot,
  ApiErrorStat,
  DeviceCapabilities,
  DeviceIdentity,
  DeviceProbePath,
  DeviceProfile,
  DeviceReport,
  DeviceReportEndpoint,
  DeviceReportWrite,
  EndpointProbe,
  EndpointState,
  FeatureCapability,
  FieldShape,
  LoginScheme,
  ProbeOrigin,
  StructureKind,
  TokenFlow,
} from "./device-profile.ts";
import type { DeviceFeature, ReadSection, WriteFeature } from "./features.ts";
import type { DeviceVerification, VerifiedFeatureReport } from "./firmware.ts";
import type { DeviceAccessSnapshot, FeatureWriteAccess, ReadCapability, ReadState, ReadbackOutcome, ReadbackReason, WriteAccess, WriteCheck, WriteFeatureState, WriteResultRecord } from "./device-access.ts";
import type { DisabledWrite, PublicTokenRecord } from "./console-settings.ts";
import type { AgentTestPlan, AgentTestSetting, AgentTestStatus, AgentTestTokenChoice, AgentTestView } from "./agent-test.ts";
import type { ConnectionPauseStatus } from "./connection-pause.ts";
import type { AvoidanceBroadcastPayload, ConnectionTestResult, ControlAppliedEvent, SchedulerStatusSnapshot } from "./scheduler.ts";
import type { SelfHealStatus } from "./self-heal-status.ts";
import type { RedialStatus, SettingWrite } from "./write-effect.ts";
export type { RedialStatus, SettingWrite } from "./write-effect.ts";
import type { VcardImportSummary } from "./sms/contacts.ts";
import type { ForwardingStatus } from "./sms/forwarding.ts";
export type { ForwardingChange, ForwardingStatus } from "./sms/forwarding.ts";
import type {
  SmsSendPreview,
  SmsSentEvent,
  SmsStatusSnapshot,
  SmsSyncSummary,
  SmsUpdatedEvent,
} from "./sms/service.ts";
import type {
  ContactRecord,
  CountryDialInfo,
  DeletedSmsMessage,
  EnrichedSmsMessage,
  SenderInfo,
  SmsSendResult,
  SmsThreadDetail,
  SmsThreadSummary,
} from "./sms/types.ts";
import type { TimeSeriesQueryResult } from "./timeseries.ts";
import type { CircuitBreakerState, SupportedLocale } from "./types.ts";

export type {
  AccessControlSnapshot,
  AlertEventRecord,
  AntennaModeName,
  FirewallSwitchState,
  AvoidanceBroadcastPayload,
  ChannelDeliveryStats,
  CircuitBreakerState,
  ContactRecord,
  ControlAppliedEvent,
  CountryDialInfo,
  DeletedSmsMessage,
  EnrichedSmsMessage,
  GlobalTelemetrySnapshot,
  LockVerification,
  MacFilterEntry,
  NeighborScanSnapshot,
  PersistedLockState,
  RouterSettingsSnapshot,
  SchedulerStatusSnapshot,
  SenderInfo,
  SmsSendPreview,
  SmsSendResult,
  SmsSentEvent,
  SmsStatusSnapshot,
  SmsSyncSummary,
  SmsThreadDetail,
  SmsThreadSummary,
  SmsUpdatedEvent,
  SpeedTickPayload,
  SupportedLocale,
  TerminalTopologySnapshot,
  TimeRule,
  TimeRuleInput,
  TimeRulesState,
  VcardImportSummary,
  WifiFilterMode,
  WifiFilterPolicy,
  WifiMacFilterState,
};
export type { AgentTestPlan, AgentTestSetting, AgentTestStatus, AgentTestTokenChoice, AgentTestView };
export type {
  ApiErrorSnapshot,
  ApiErrorStat,
  DeviceAccessSnapshot,
  DisabledWrite,
  FeatureWriteAccess,
  ReadCapability,
  ReadSection,
  ReadState,
  ReadbackOutcome,
  ReadbackReason,
  WriteAccess,
  WriteCheck,
  WriteFeature,
  WriteFeatureState,
  WriteResultRecord,
  DeviceCapabilities,
  DeviceFeature,
  DeviceIdentity,
  DeviceProbePath,
  DeviceProfile,
  DeviceReport,
  DeviceReportEndpoint,
  DeviceReportWrite,
  DeviceVerification,
  EndpointProbe,
  EndpointState,
  FeatureCapability,
  FieldShape,
  LoginScheme,
  ProbeOrigin,
  StructureKind,
  TokenFlow,
};
export type { NeighborCellEntry, TerminalAccessMedium, TerminalHostEntry } from "./cpe-domain.ts";
export type { SchedulerMode } from "./scheduler.ts";
export type { ConnectionPauseStatus, PauseBlock } from "./connection-pause.ts";
export type { TimeSeriesBucketPoint, TimeSeriesPreset } from "./timeseries.ts";

// ── Errors (§1.4) ────────────────────────────────────────────────────────────

export type ApiErrorCode =
  | "MISDIRECTED_HOST"
  | "BAD_URL"
  | "METHOD_NOT_ALLOWED"
  | "CSRF_REJECTED"
  | "UNAUTHORIZED"
  | "TOKEN_EXPIRED"
  | "RATE_LIMITED"
  | "NOT_FOUND"
  | "SMS_DISABLED"
  | "LOCALE_NOT_FOUND"
  | "INTERNAL_ERROR"
  | "BAD_PAYLOAD"
  | "VALIDATION_ERROR"
  | "BROWSER_SESSION_YIELDED"
  | "PEER_DAEMON_ACTIVE"
  | "QUEUE_FULL"                  // 503: the queue is full, or FengSui is stopping and the request never started (`retrySafe: true`)
  | "WRITE_OUTCOME_UNKNOWN"       // 503: FengSui stopped while this write was in its session: it may or may not have taken effect (`retrySafe: false`)
  | "CIRCUIT_BREAKER_OPEN"
  | "CPE_UPSTREAM_ERROR"
  | "SMS_SEND_FAILED"
  | "RECIPIENT_NOT_ALLOWED"       // 403: a token's SMS to a number the owner never saved or messaged, under the agent send policy `known` (nothing was sent)
  | "SMS_RATE_LIMITED"            // 429: a token's SMS beyond the agent send budget per hour, shared with MCP send_sms (nothing was sent)
  | "SSE_LIMIT_REACHED"
  | "READ_ONLY_TOKEN"
  | "TOKEN_NOT_PERMITTED"         // 403: the token lacks the permission this request needs (`permission`; v1.8.0)
  | "CONSOLE_ONLY"                // 403: /api/console/* with a Bearer token (credentials change only from a console session)
  | "CPE_NOT_CONFIGURED"          // 409: no router connection yet (finish the setup in the console)
  | "DEVICE_UNVERIFIED_READ_ONLY" // 409: FengSui has no implementation of this write for the router's model, or the router did not show what the write needs (nothing was sent)
  | "DEVICE_WRITE_DISABLED"       // 409: a write FengSui implements for this router, which its owner turned off for the model (nothing was sent; v1.9.0)
  | "DEVICE_NOT_IDENTIFIED"       // 409: the write's own session could not read the router's model, or the router is not identified far enough for this write yet; nothing was written
  | "ROUTER_PAUSED"               // 409: the connection to the router is paused (FengSui settings → Router); nothing was sent (`pause` says until when)
  | "CONNECTION_CHANGED"          // 409: another brand's router connection took over while the write waited in the queue; nothing was sent to either router
  | "EXPERIMENTAL_UNAVAILABLE"    // 409: a write that has no switch on this router: not implemented for it, not on it, or verified on a verified model (see `state`)
  | "AGENT_TEST_PLAN_CHANGED"     // 409: refresh the settings and permissions before confirming again
  | "AGENT_TEST_UNAVAILABLE"      // 409: the router has no experimental write for an AI agent's test (all verified, turned off or not on it, or none identified)
  | "ALREADY_SET_UP"              // 409: /api/setup/login after the console password was set
  | "WRONG_PASSWORD"              // 403: the current console password did not match
  | "PASSWORD_SIGN_IN_OFF"        // 403: /api/auth/login while password sign-in is turned off (use a linked account, or a reset code)
  | "SIGN_IN_METHOD_OFF"          // 404: a sign-in route of a provider that is not set up, or open access from a client it does not cover
  | "IDENTITY_NOT_LINKED"         // 403: the provider proved an identity that is not linked to this console
  | "SIGN_IN_PROVIDER_FAILED"     // 502: the provider could not be reached, or refused (nothing was saved)
  | "WOULD_LOCK_OUT"              // 409: the change would leave no sign-in of the owner's own (nothing was changed)
  | "CPE_TEST_FAILED"             // 400: the new router connection did not log in; nothing was saved
  | "TELEGRAM_DISABLED"           // 409: a pairing code without TELEGRAM_BOT_TOKEN
  | "MCP_DISABLED"
  | "FORBIDDEN_ORIGIN"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "STATIC_ROOT_NOT_FOUND"
  | "ASSET_NOT_FOUND"
  | "BAD_PATH"
  | "PATH_TRAVERSAL_BLOCKED"
  | "SYMLINK_ESCAPE_BLOCKED";

/** Every non-2xx body outside `/mcp`'s JSON-RPC errors. */
export interface ApiErrorEnvelope {
  ok: false;
  errorCode: ApiErrorCode;
  message: string;
  /** Only `409 BROWSER_SESSION_YIELDED`. */
  messageEn?: string;
  /** Only `409 DEVICE_UNVERIFIED_READ_ONLY`, `409 DEVICE_WRITE_DISABLED`, `409 DEVICE_NOT_IDENTIFIED` and `409 CONNECTION_CHANGED` (`message` is English there). */
  messageZh?: string;
  /** Only `409 DEVICE_UNVERIFIED_READ_ONLY` and `409 DEVICE_WRITE_DISABLED`: the router's model (`?` when it is not plain text). */
  model?: string;
  /** Only `409 DEVICE_UNVERIFIED_READ_ONLY` and `409 DEVICE_WRITE_DISABLED`: the feature the refused write belongs to. */
  feature?: DeviceFeature;
  /** Only `429 RATE_LIMITED`. */
  retryAfterSec?: number;
  /**
   * Only a sign-in setup that was not saved (`400 VALIDATION_ERROR`, `502 SIGN_IN_PROVIDER_FAILED` under
   * `/api/console/sign-in/*`): what is wrong, named so the console can say it in the owner's language
   * (`message` stays English). With `endpoint`, the address typed is that endpoint of the service and not its
   * issuer; `issuer` is the issuer the service's own document names, where it could be read.
   */
  signIn?: { problem: SignInProblem; endpoint?: OidcEndpointKind; issuer?: string };
  /** Only `403 TOKEN_NOT_PERMITTED`: the permission the token lacks (`all`: a change that needs every permission). */
  permission?: TokenPermission | "all";
  /** Only `409 BROWSER_SESSION_YIELDED`. */
  avoidance?: AvoidanceBroadcastPayload;
  /** Only `409 ROUTER_PAUSED`: the pause, with its end. */
  pause?: ConnectionPauseStatus;
  /** Only `409 PEER_DAEMON_ACTIVE`. */
  peerAddress?: string | null;
  /** Only `423 CIRCUIT_BREAKER_OPEN`. */
  circuitBreaker?: CircuitBreakerState;
  /** Only `502 SMS_SEND_FAILED`. */
  result?: SmsSendResult;
  /** Only `502 SMS_SEND_FAILED`. */
  resolvedPhones?: string[];
  /** Only `503 QUEUE_FULL` (`true`: nothing was sent) and `503 WRITE_OUTCOME_UNKNOWN` (`false`: the write may have reached the router; read its state before sending it again). */
  retrySafe?: boolean;
  /** Only `400 CPE_TEST_FAILED`: why the router connection did not log in. */
  connectionTest?: ConnectionTestResult;
  /** Only `409 EXPERIMENTAL_UNAVAILABLE`: what the feature is on this router (not implemented, unsupported, unknown; verified on a verified model). */
  state?: WriteFeatureState;
}

// ── Public, auth and i18n (§2.1) ─────────────────────────────────────────────

export interface HealthResponse {
  /** `false` (with status 503): one task has held the router queue for longer than any session may, so the daemon is stuck. */
  ok: boolean;
  service: "cpe-dash";
  codename: "FengSui";
  version: string;
  uptimeSec: number;
  /**
   * How long the task holding the router queue now has run, in seconds (`null`: the queue is idle).
   * A router that is offline, paused or not set up keeps the daemon healthy: only a stuck queue does not.
   */
  busySec: number | null;
  /** Which build this is: the commit and when it was built (left out by a daemon from before v1.12.0). */
  build?: BuildInfo;
}

export interface LocaleCatalogResponse {
  ok: true;
  locale: SupportedLocale;
  catalog: Record<string, unknown>;
}

export interface AuthStatusResponse {
  ok: true;
  authenticated: boolean;
  locale: SupportedLocale;
  /** No console password yet (a fresh install): the login page shows the first-time setup. */
  setupRequired: boolean;
  /** What the sign-in page offers this client. */
  methods: SignInMethods;
}

/** The ways this client may sign in right now. */
export interface SignInMethods {
  password: boolean;
  /** GitHub is set up and at least one GitHub account is linked. */
  github: boolean;
  /** Cloudflare Access is set up and this request came through it. */
  access: boolean;
  /** Open access is on and covers this client's address: no sign-in needed. */
  open: boolean;
  /** The owner's name for the OpenID Connect service, when it is set up and an account of it is linked; else `null`. */
  oidc: string | null;
}

export type SignInProviderName = "github" | "cloudflare-access" | "oidc";

export interface LinkedIdentitySummary {
  id: string;
  provider: SignInProviderName;
  /** `@login` or an email address. */
  label: string;
  addedAtIso: string;
  lastUsedAtIso: string | null;
  /** Its provider is set up, so it can sign in. */
  usable: boolean;
  /** The identity this console session signed in with. */
  current: boolean;
}

/** `GET /api/console/sign-in` and every change under it (console session only). */
export interface SignInSettingsResponse {
  ok: true;
  password: { set: boolean; enabled: boolean };
  github: {
    /** `null`: not set up. The client secret is never sent back. */
    clientId: string | null;
    /** The "Authorization callback URL" to give the OAuth app, for the address the console is open at. */
    callbackUrl: string;
    /** GitHub's page for registering the OAuth app, with name, address and callback filled in. */
    registerUrl: string;
  };
  access: {
    teamDomain: string | null;
    audience: string | null;
    /** What this request's own Access assertion says (unverified until saved): `null` when the console is not opened through Access. */
    detected: { teamDomain: string; audience: string; email: string | null } | null;
  };
  /** Another sign-in service that speaks OpenID Connect (`null` fields: not set up). The client secret is never sent back. */
  oidc: { name: string | null; issuer: string | null; clientId: string | null; /** The redirect URI to give the service. */ callbackUrl: string };
  identities: LinkedIdentitySummary[];
  open: { enabled: boolean; networks: string[]; /** This client's address, and whether the networks cover it. */ clientAddress: string; clientCovered: boolean };
  /** What this session signed in with. */
  sessionVia: "password" | "code" | "open" | SignInProviderName;
  /** The ways back in that need no sign-in: `cpe-dash reset-login` always works; Telegram /reset when it is on. */
  recovery: { command: true; telegram: boolean };
}

/** `POST /api/console/sign-in/github/link`: where to send the browser to link a GitHub account. */
export interface SignInLinkStartResponse {
  ok: true;
  url: string;
}

/** `GET /api/console` (console session only): what the console manages instead of `.env`. */
export interface ConsoleSettingsResponse {
  history?: import("./history-retention.ts").HistorySettings;
  ok: true;
  /** The router connection; the password itself is never sent back. */
  cpe: { url: string; username: string; passwordSet: boolean; family?: RouterFamily; /** The certificate trusted for it by fingerprint (an HTTPS router with a certificate of its own). */ certFingerprint?: string } | null;
  login: { changedAtIso: string | null; fromEnv: boolean };
  /** Imported from `.env` on upgrade and not yet confirmed in the guided check. */
  reviewPending: boolean;
  telegram: { configured: boolean; resetEnabled: boolean };
  /** `/metrics`: the effective switch, who set it, and what `.env` (METRICS_ENABLED) says. */
  metrics: { enabled: boolean; source: "console" | "env"; envEnabled: boolean };
  /** Agent tests, SMS sent by tokens, self-healing, alerts and SMS behaviour: each value in force, who set it, and `.env`'s. */
  behaviour: BehaviourReport;
}

/** `POST /api/console/cpe/test` (and the `result` of a refused `POST /api/console/cpe`). */
export interface ConnectionTestResponse {
  ok: true;
  result: ConnectionTestResult;
  /** The family the test ran as: the one asked for, the stored one, or the one detection told (absent when detection placed none). */
  family?: RouterFamily;
}

export interface SaveConnectionResponse {
  ok: true;
  result: ConnectionTestResult;
  settings: ConsoleSettingsResponse;
}

export interface TokensResponse {
  ok: true;
  tokens: PublicTokenRecord[];
}

/** `POST /api/console/tokens`: the token is shown this once; only its hash is kept. */
export interface CreateTokenResponse {
  ok: true;
  token: string;
  record: PublicTokenRecord;
}

export interface RevokeTokenResponse {
  ok: true;
  record: PublicTokenRecord;
}

/** `POST /api/console/tokens/permissions` `…/lifetime` and `…/notice`: the token as it is now (its value is unchanged). */
export interface TokenPermissionsResponse {
  ok: true;
  record: PublicTokenRecord;
}

/** `POST /api/console/tokens/masking`: the token, stating whether identifiers are masked in what it gets. */
export interface TokenMaskingResponse {
  ok: true;
  record: PublicTokenRecord;
}

export interface PairingCodeResponse {
  ok: true;
  code: string;
  expiresInSec: number;
  /** A group pairing code (it also links a group; the request said `{ group: true }`). */
  group: boolean;
  /** The exact message to send: `/auth CODE`, or `/auth@bot CODE` for a group once the bot's name is known. */
  command: string;
}

/** A Telegram chat that gets the bot's notifications and may use its commands (FengSui settings → Telegram). */
export interface TelegramChatRecord {
  chatId: string;
  /** Telegram gives private chats positive IDs and groups negative ones. */
  kind: "private" | "group";
  /** Listed in TELEGRAM_CHAT_IDS: authorized by `.env`, so only editing `.env` removes it. */
  fromEnv: boolean;
  /** How `/auth` linked it: a full-access token, a pairing code in a private chat, a group pairing code; `null` when only `.env` authorizes it. */
  linkedWith: "token" | "code" | "group-code" | null;
  /** The token that linked it (revoking that token unlinks the chat). */
  tokenName: string | null;
  /** A group linked with a group code: the member who linked it, the only one who may act there. */
  linkedBy: string | null;
  /** A group linked with a group code: the forum topic it posts to (`null`: the group itself, or General). */
  topic: number | null;
  /** When `/auth` linked it (`null` for a chat only `.env` authorizes). */
  linkedAtIso: string | null;
}

/** `GET /api/console/telegram/chats`, and `POST /api/console/telegram/unlink` with the list that is left. */
export interface TelegramChatsResponse {
  ok: true;
  /** Chats linked with `/auth`, newest first, then those only TELEGRAM_CHAT_IDS authorizes, in its order. */
  chats: TelegramChatRecord[];
}

export interface AuditResponse {
  ok: true;
  entries: AuditEntry[];
}

export interface AuthLoginResponse {
  ok: true;
  authenticated: true;
  expiresAtIso: string;
}

export interface AuthLogoutResponse {
  ok: true;
  authenticated: false;
}

// ── Device identity and capabilities (§2.9) ──────────────────────────────────

/**
 * `GET /api/device/profile` (any signed-in caller): the router's identity, verification and
 * capabilities from the last probe (daemon start or a console test of the router in use), `null`
 * before the first one, the builds FengSui was verified on, and the router's row of the Supported
 * devices table (`null` before a router is identified).
 */
export interface DeviceProfileResponse {
  ok: true;
  profile: DeviceProfile | null;
  verifiedFirmware: Array<{ model: string; softwareVersion: string }>;
  /** Hardware evidence by feature, including reports that cover only part of a model. */
  verifiedFeatureReports: VerifiedFeatureReport[];
  support: DeviceSupportRow | null;
}

/**
 * `GET` / `POST /api/console/experimental` (console session only): what each write is on this router
 * (`device.features`: on every model, `enabled` by default where FengSui implements it and nobody verified it)
 * and the writes its owner turned off for this model.
 */
export interface ExperimentalWritesResponse {
  ok: true;
  device: DeviceAccessSnapshot;
  disabled: DisabledWrite[];
  /** The last writes that read themselves back (oldest first): endpoints, router code and read-back, never a value written. */
  writes: WriteResultRecord[];
  /** The AI agent test at one click: the one in progress, and what starting it would turn on now. */
  agentTest: AgentTestStatus;
}

/**
 * `POST /api/console/agent-test` (console session only): `start` sets what `agentTest.plan` lists for
 * the router's `model` as the console showed it, for SMS too with `sms: true`, and gives `tokenId` (one of
 * the plan's tokens; `null`: none) what the test needs; `end` puts back what the test turned on; `ack`
 * reads its reminder (`alertId`: the reminder alert the console showed).
 */
export type AgentTestRequest =
  | { action: "start"; model: string; revision: string; tokenId?: string | null; sms?: boolean }
  | { action: "end" }
  | { action: "ack"; alertId?: string };

/** `POST /api/console/agent-test`: the experimental writes and the test after the change, and the settings (the switches may have changed). */
export interface AgentTestResponse extends ExperimentalWritesResponse {
  settings: ConsoleSettingsResponse;
}

/** `POST /api/console/experimental`: turn one experimental write off (`enabled: false`) or back on, for the router's model. */
export interface ExperimentalWriteRequest {
  feature: WriteFeature;
  enabled: boolean;
}

/**
 * `GET /api/console/device-report` (console session only): the desensitized device report. Structure
 * only, values just for the allowlist; the user decides whether to share it. Nothing is uploaded.
 */
export interface DeviceReportResponse {
  ok: true;
  report: DeviceReport;
}

// ── Telemetry, history, neighbors, topology, settings (§2.2–2.3) ─────────────

export interface TelemetryEndpointResponse {
  ok: true;
  schedulerStatus: SchedulerStatusSnapshot;
  lockState: PersistedLockState;
  lockVerification: LockVerification;
  telemetry: GlobalTelemetrySnapshot | null;
  recentAlerts: ReadonlyArray<AlertEventRecord>;
}

/**
 * On the routes that read the router now (`.../refresh`, the neighbour scan). `fresh` is false when it
 * could not be read just then (someone is on the router's own page, the connection is paused, the
 * breaker is open): the answer then carries the reading FengSui already had. A telemetry reading taken
 * less than two seconds before the request counts as fresh.
 */
export interface ReadNow {
  fresh: boolean;
}

export interface TelemetryRefreshResponse extends ReadNow {
  ok: true;
  schedulerStatus: SchedulerStatusSnapshot;
  telemetry: GlobalTelemetrySnapshot | null;
}

export interface SessionStatusResponse {
  ok: true;
  status: SchedulerStatusSnapshot;
  /** A verified external edit may end a rollback window without a control event. */
  lockState: PersistedLockState;
  lockVerification: LockVerification;
  /** What WAN self-healing will do next (both parts off: `afterMin` is `null`). */
  selfHeal: SelfHealStatus;
}

export type TimeSeriesEndpointResponse = { ok: true } & TimeSeriesQueryResult;

export interface NeighborsEndpointResponse {
  ok: true;
  schedulerStatus: SchedulerStatusSnapshot;
  neighbors: NeighborScanSnapshot | null;
}

export interface TopologyEndpointResponse {
  ok: true;
  schedulerStatus: SchedulerStatusSnapshot;
  topology: TerminalTopologySnapshot | null;
}

export interface SettingsEndpointResponse {
  ok: true;
  schedulerStatus: SchedulerStatusSnapshot;
  lockState: PersistedLockState;
  lockVerification: LockVerification;
  settings: RouterSettingsSnapshot | null;
}

export interface SettingsRefreshResponse extends ReadNow {
  ok: true;
  schedulerStatus: SchedulerStatusSnapshot;
  settings: RouterSettingsSnapshot | null;
}

export interface AlertsResponse {
  ok: true;
  alerts: ReadonlyArray<AlertEventRecord>;
  notifications: Record<string, ChannelDeliveryStats> | null;
}

// ── Controls (§2.4) ──────────────────────────────────────────────────────────

/** `band-lock`, `cell-lock` and `unlock`. */
export interface LockStateResponse {
  ok: true;
  lockState: PersistedLockState;
}

export interface RebootResponse {
  ok: true;
  rebooting: true;
  requestedAtIso: string;
}

export interface ReconnectResponse {
  ok: true;
  /** The router took the command; it does not say that the connection went down (see `redial`). */
  reconnecting: true;
  requestedAtIso: string;
  /** What the polls have seen of it: at first nothing. It goes on in the telemetry's `redial`. */
  redial?: RedialStatus;
}

export interface SecurityControlResponse {
  ok: true;
  settings: RouterSettingsSnapshot | null;
}

export interface Wifi7ControlResponse {
  ok: true;
  /** What was asked for. `writes`: whether a reading has confirmed it (as in the settings' `writes`). */
  wifi7: { mloEnable: boolean; dbhoEnable: boolean; writes: SettingWrite[] };
}

export interface AntennaControlResponse {
  ok: true;
  /** What was asked for, and whether a reading has confirmed it (`writes`). */
  antenna: { mode: AntennaModeName; rawCode: number; writes: SettingWrite[] };
}

export interface MobileDataControlResponse {
  ok: true;
  /** What was asked for; `writes` says whether a reading has confirmed it. */
  mobileDataEnabled: boolean;
  writes: SettingWrite[];
}

// ── Cellular settings (`src/cellular.ts`): one read, and the writes under `/api/control/` ──

/** `GET /api/cellular` (the settings last read) and `POST /api/cellular/refresh` (read them now). */
export interface CellularEndpointResponse {
  ok: true;
  schedulerStatus: SchedulerStatusSnapshot;
  /** `null`: not read yet, or this router's interface has no read for any of them. */
  cellular: CellularSettingsSnapshot | null;
}

/** The settings after a write, read in a session of their own (`null`: that read did not get in). */
interface WithCellular {
  cellular: CellularSettingsSnapshot | null;
}

export interface NetworkModeControlResponse extends WithCellular {
  ok: true;
  /** What was asked for; `readback`: what the write's own session read of it. */
  networkMode: NetworkMode;
  readback: ReadbackOutcome;
}

/** What the router's own scan for nearby cells found. */
export interface NeighborScanResponse {
  ok: true;
  neighbors: NeighborScanSnapshot;
  /** Why the list is empty (the router found none or was not done); `null` when it is not. */
  note: string | null;
}

/** What a scan found. The names are the operators' own text. */
export interface OperatorScanResponse {
  ok: true;
  operators: OperatorChoice[];
}

export interface OperatorControlResponse extends WithCellular {
  ok: true;
  /** What was asked for; `readback`: what the write's own session read of it. */
  operator: OperatorSelection;
  readback: ReadbackOutcome;
}

export interface SimSlotControlResponse extends WithCellular {
  ok: true;
  simSlot: SimSlotRef;
}

/** `accepted: false`: the card refused the PIN (sent once, not tried again). */
export interface SimPinControlResponse extends SimPinOutcome {
  ok: true;
}

export interface AirplaneModeControlResponse {
  ok: true;
  airplaneMode: boolean;
}

export interface RoamingControlResponse {
  ok: true;
  /** The switch as read back, or what was asked for where it could not be (`write.state` is then `unread`). */
  dataRoaming: boolean;
  write: SettingWrite<"dataRoaming">;
}

export interface ApnControlResponse extends WithCellular {
  ok: true;
  apnMode: "auto" | "manual";
}

export interface DataLimitControlResponse extends WithCellular {
  ok: true;
  dataLimit: DataLimitSetting;
}

export interface TrafficResetResponse {
  ok: true;
  reset: true;
}

/** `ussd.text` is the operator's own words: third-party content. */
export interface UssdResponse {
  ok: true;
  ussd: UssdAnswer;
}

/** Devices the access-control writes refuse to cut off, as seen for this caller. */
export interface AccessGuardInfo {
  /** The machine running FengSui (`IsLocalDevice` in HostInfo); `null` before the first topology read. */
  daemonHostMac: string | null;
  /** The caller's own device when its address is a LAN host; `null` behind a proxy or Tailscale. */
  requesterMac: string | null;
}

export interface AccessControlEndpointResponse {
  ok: true;
  schedulerStatus: SchedulerStatusSnapshot;
  accessControl: AccessControlSnapshot | null;
  guard: AccessGuardInfo;
}

export interface AccessControlChangeResponse {
  ok: true;
  accessControl: AccessControlSnapshot | null;
  /** `false` when already there, or a firewall write could not be verified. */
  changed: boolean;
  /** False if the router accepted the request but the read-back could not confirm it. */
  verified?: boolean;
  /** Other devices the change cut off (stored blacklist entries, Wi-Fi devices left off a whitelist). */
  alsoBlocked: string[];
}

export interface ResetBreakerResponse {
  ok: true;
  circuitBreaker: CircuitBreakerState;
  status: SchedulerStatusSnapshot;
}

/** `POST /api/session/pause`: `minutes` is whole, from 1 to 120, counted from now. */
export interface PauseConnectionRequest {
  minutes: number;
  confirm: true;
}

/** `POST /api/session/pause` and `POST /api/session/resume`. */
export interface PauseConnectionResponse {
  ok: true;
  pause: ConnectionPauseStatus;
  status: SchedulerStatusSnapshot;
}

// ── SMS and contacts (§2.5) ──────────────────────────────────────────────────

export interface SmsStatusResponse {
  ok: true;
  status: SmsStatusSnapshot;
}

/** GET / POST /api/sms/forwarding. Recipients are returned only to an authenticated console. */
export interface SmsForwardingResponse {
  ok: true;
  forwarding: ForwardingStatus;
}

export interface SmsCountriesResponse {
  ok: true;
  /** `DEFAULT_COUNTRY_CODE`, else the SIM's country; `""` while neither is known (a number without `+` is refused). */
  defaultCountryCode: string;
  countries: ReadonlyArray<CountryDialInfo>;
}

export interface SmsThreadsResponse {
  ok: true;
  threads: SmsThreadSummary[];
  status: SmsStatusSnapshot;
}

export interface SmsThreadResponse {
  ok: true;
  thread: SmsThreadDetail;
}

export interface SmsContactsResponse {
  ok: true;
  total: number;
  contacts: ContactRecord[];
}

export interface SmsPreviewResponse {
  ok: true;
  preview: SmsSendPreview;
}

export interface SmsSendResponse {
  ok: true;
  result: SmsSendResult;
  resolvedPhones: string[];
  messages: EnrichedSmsMessage[];
}

export interface SmsReadResponse {
  ok: true;
  count: number;
  uids: string[];
}

export interface SmsDeleteResponse {
  ok: true;
  deleted: number;
  uids: string[];
  /** Days FengSui keeps them in Recently deleted (`0`: deleted for good). */
  trashDays: number;
}

/** `GET /api/sms/trash`: Recently deleted, the newest deletion first. */
export interface SmsTrashResponse {
  ok: true;
  messages: DeletedSmsMessage[];
  trashDays: number;
}

export interface SmsRestoreResponse {
  ok: true;
  restored: number;
  uids: string[];
}

export interface SmsPurgeResponse {
  ok: true;
  purged: number;
  uids: string[];
}

export interface SmsSyncResponse {
  ok: true;
  summary: SmsSyncSummary | null;
  status: SmsStatusSnapshot;
}

export interface ContactUpsertResponse {
  ok: true;
  contact: ContactRecord;
}

export interface ContactDeleteResponse {
  ok: true;
  deleted: boolean;
}

export interface VcardImportResponse {
  ok: true;
  summary: VcardImportSummary;
}

// ── Request bodies (§2.4–2.5; the daemon re-validates every field) ──────────

export interface BandLockRequest {
  lteBands?: Array<string | number> | "all";
  nrBands?: Array<string | number> | "all";
}

export interface CellLockRequest {
  rat: "LTE" | "NR";
  band: string | number;
  arfcn: number;
  /** Omitted or `null`: lock the frequency (`lock_mode=1`). */
  pci?: number | null;
  /**
   * Further candidate cells of the same RAT (at most 9), each with its PCI, on a router that locks
   * several cells at once; any other router refuses them before anything is sent.
   */
  more?: Array<{ band: string | number; arfcn: number; pci: number }>;
}

// Cellular settings: every one of these also needs `confirm: true`

export interface NetworkModeRequest {
  mode: NetworkMode;
  /** How 5G attaches, only where `GET /api/cellular` lists `networkMode.fiveGMode`; left out, it stays. */
  fiveGMode?: FiveGMode;
  confirm: true;
}

export type OperatorRequest = { mode: "auto"; confirm: true } | { mode: "manual"; plmn: string; rat?: OperatorRat | null; confirm: true };

export interface SimSlotRequest {
  kind: SimSlotRef["kind"];
  /** The first of its kind when left out. */
  index?: number;
  confirm: true;
}

/** `enter`: unlock a card that waits for its PIN; `lock` / `unlock`: ask for the PIN at every start, or not. */
export interface SimPinRequest {
  action?: "enter" | "lock" | "unlock";
  pin: string;
  confirm: true;
}

export interface CellularSwitchRequest {
  enabled: boolean;
  confirm: true;
}

export type ApnRequest = { mode: "auto"; confirm: true } | { mode: "manual"; apn: string; ipType?: ApnIpType; auth?: ApnAuthMode; username?: string; password?: string; confirm: true };

export interface DataLimitRequest {
  enabled: boolean;
  bytes?: number | null;
  alertPercent?: number | null;
  confirm: true;
}

export type UssdSendRequest = { action?: "send" | "reply"; code: string; confirm: true } | { action: "cancel"; confirm: true };

export type { ApnView, CellularSettingsSnapshot, DataLimitSetting, FiveGMode, NetworkMode, OperatorChoice, OperatorSelection, SimPinOutcome, SimSlotRef, UssdAnswer };

export interface SecurityControlRequest {
  expectedRouter?: string;
  expectedRevision?: string;
  upnpEnabled?: boolean;
  dmz?: { enabled: boolean; ipAddress?: string };
  firewall?: Partial<FirewallSwitchState>;
}

export interface Wifi7ControlRequest {
  mloEnable?: boolean;
  dbhoEnable?: boolean;
}

export interface LanSettingsResponse {
  ok: true;
  settings: LanSettings | null;
}

export type LanChangeResponse = LanResult & { ok: true };

export interface WifiDeviceAccessRequest {
  expectedRouter?: string;
  expectedRevision?: string;
  expectedMode?: WifiFilterMode;
  action: "block" | "unblock";
  macAddress: string;
  name?: string;
  confirm: true;
}

/** A policy change replaces the entire firewall table. An edit keeps the live policy. */
export type FirewallMacFilterRequest = { expectedRouter?: string; expectedRevision?: string } & (
  | { mode: "deny" | "allow"; entries: MacFilterEntry[]; confirm: true }
  | { expectedPolicy?: "deny" | "allow"; add?: MacFilterEntry[]; remove?: string[]; confirm: true });

/** `mode` (with optional `entries`) switches the filter; otherwise `add` / `remove` edit the active list. */
export interface WifiMacFilterRequest {
  expectedRouter?: string;
  expectedRevision?: string;
  expectedMode?: WifiFilterMode;
  mode?: WifiFilterMode;
  entries?: MacFilterEntry[];
  add?: MacFilterEntry[];
  remove?: string[];
  confirm: true;
}

export interface TimeRuleRequest {
  expectedRouter?: string;
  expectedRevision?: string;
  action: "create" | "update" | "delete";
  id?: string;
  rule?: TimeRuleInput;
  confirm: true;
}

export interface SmsPreviewRequest {
  phone?: string;
  content: string;
  countryCode?: string;
}

export interface SmsSendRequest {
  phone?: string;
  phones?: string[];
  content: string;
  countryCode?: string;
}

export interface SmsReadRequest {
  uids?: string[];
  threadKey?: string;
}

export interface ContactUpsertRequest {
  phone: string;
  name: string;
  note?: string;
}

// ── `/api/events` (§3) ───────────────────────────────────────────────────────

export interface SseHelloPayload {
  clientId: string;
  /** A change across streams invalidates every cached chart, including custom ranges. */
  historyRevision?: string;
  connectedAtIso: string;
  heartbeatMs: number;
  schedulerStatus: SchedulerStatusSnapshot;
  avoidance: AvoidanceBroadcastPayload;
  telemetry: GlobalTelemetrySnapshot | null;
  lockState: PersistedLockState;
  lockVerification: LockVerification;
  sms: SmsStatusSnapshot | null;
}

/** The first frame of every `/api/events` stream, minus the per-connection fields the bus adds. */
export type SseInitialSnapshot = Omit<SseHelloPayload, "clientId" | "connectedAtIso" | "heartbeatMs" | "historyRevision">;

/** `event:` name → `data:` payload of every named `/api/events` frame. */
export interface SseEventPayloads {
  hello: SseHelloPayload;
  speed: SpeedTickPayload;
  telemetry: GlobalTelemetrySnapshot;
  neighbors: NeighborScanSnapshot;
  topology: TerminalTopologySnapshot;
  settings: RouterSettingsSnapshot;
  "settings:invalidated": Record<string, never>;
  "access-control": AccessControlSnapshot;
  /** The connection or router changed. Discard device lists and settings read from its predecessor. */
  "router:changed": Record<string, never>;
  "history:changed": { clearLive: boolean; historyRevision?: string };
  "session:avoidance": AvoidanceBroadcastPayload;
  /** The connection was paused, or the pause ended (asked for, or its time was up). */
  "session:pause": ConnectionPauseStatus;
  "control:applied": ControlAppliedEvent;
  alert: AlertEventRecord;
  "sms:new": EnrichedSmsMessage;
  "sms:sent": SmsSentEvent;
  "sms:updated": SmsUpdatedEvent;
  "sms:sync": SmsSyncSummary;
  "sms:status": SmsStatusSnapshot;
  "contacts:updated": { total: number };
}

/** A calendar view reads rolling history. Only an explicit save creates an independent copy. */
export interface YearReportResponse {
  ok: true;
  reports: import("./year-archive.ts").ReportRef[];
  calendar?: import("./year-archive.ts").ReportCalendar;
  limit: number;
  detail: "list" | "summary" | "full" | "day";
  report: import("./year-report.ts").YearReport | null;
}

export interface YearReportSaved {
  ok: true;
  saved: import("./year-archive.ts").ReportRef;
}

/** Encrypted owner preferences. A token never sees schedules or their device names. */
export interface AccessScheduleResponse {
  ok: true;
  jobs: import("./access-timer-state.ts").AccessTimerView[];
}
