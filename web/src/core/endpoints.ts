import type { SipChange } from "../../../src/network-rules.ts";
import type { ForwardChange } from "../../../src/network-rules.ts";
import type { DomainChange } from "../../../src/network-rules.ts";
import type { IpChange } from "../../../src/network-rules.ts";
import type { NicknameChange, NicknameResult } from "../../../src/device-nickname.ts";
import type { LanSection, ReservationChange } from "../../../src/lan-settings.ts";
import type {
  AirplaneModeControlResponse,
  ApnControlResponse,
  ApnRequest,
  CellularEndpointResponse,
  CellularSwitchRequest,
  DataLimitControlResponse,
  DataLimitRequest,
  FiveGMode,
  NetworkMode,
  NetworkModeControlResponse,
  NetworkModeRequest,
  OperatorControlResponse,
  OperatorRequest,
  OperatorScanResponse,
  RoamingControlResponse,
  SimPinControlResponse,
  SimPinRequest,
  SimSlotControlResponse,
  SimSlotRef,
  SimSlotRequest,
  TrafficResetResponse,
  UssdResponse,
  UssdSendRequest,
  AgentTestRequest,
  AgentTestResponse,
  LanSettingsResponse,
  LanChangeResponse,
  AccessControlChangeResponse,
  AccessControlEndpointResponse,
  FirewallMacFilterRequest,
  AlertsResponse,
  AntennaControlResponse,
  AntennaModeName,
  AuthLoginResponse,
  AuthLogoutResponse,
  AuditResponse,
  AuthStatusResponse,
  SignInLinkStartResponse,
  SignInSettingsResponse,
  ConnectionTestResponse,
  ConsoleSettingsResponse,
  AccessScheduleResponse,
  YearReportResponse,
  YearReportSaved,
  CreateTokenResponse,
  PairingCodeResponse,
  RevokeTokenResponse,
  SaveConnectionResponse,
  TelegramChatsResponse,
  TokenMaskingResponse,
  TokenPermissionsResponse,
  TokensResponse,
  BandLockRequest,
  CellLockRequest,
  ContactDeleteResponse,
  ContactUpsertRequest,
  ContactUpsertResponse,
  DeviceProfileResponse,
  DeviceReportResponse,
  ExperimentalWriteRequest,
  ExperimentalWritesResponse,
  HealthResponse,
  LockStateResponse,
  MobileDataControlResponse,
  NeighborScanResponse,
  NeighborsEndpointResponse,
  RebootResponse,
  ReconnectResponse,
  PauseConnectionResponse,
  ReadNow,
  ResetBreakerResponse,
  SecurityControlRequest,
  SecurityControlResponse,
  SessionStatusResponse,
  SettingsEndpointResponse,
  SettingsRefreshResponse,
  SmsContactsResponse,
  SmsCountriesResponse,
  SmsDeleteResponse,
  SmsPurgeResponse,
  SmsRestoreResponse,
  SmsTrashResponse,
  SmsPreviewRequest,
  SmsPreviewResponse,
  SmsReadRequest,
  SmsReadResponse,
  SmsSendRequest,
  SmsSendResponse,
  SmsStatusResponse,
  ForwardingChange,
  SmsForwardingResponse,
  SmsSyncResponse,
  SmsThreadResponse,
  SmsThreadsResponse,
  TelemetryEndpointResponse,
  TelemetryRefreshResponse,
  TimeRuleRequest,
  TimeSeriesEndpointResponse,
  TopologyEndpointResponse,
  VcardImportResponse,
  Wifi7ControlRequest,
  Wifi7ControlResponse,
  WifiDeviceAccessRequest,
  WifiMacFilterRequest,
} from "../../../src/api-contract.ts";
import type { RouterFamilyChoice } from "../../../src/router-family.ts";
import type { HistoryChange, HistoryReview } from "../../../src/history-retention.ts";
import type { BehaviourOverrides } from "../../../src/behaviour-settings.ts";
import type { TokenNotice, TokenPermission } from "../../../src/console-policy.ts";
import type { RestOperation } from "../../../src/operations/registry.ts";
import { REST_ROUTES } from "../../../src/operations/routes.ts";
import type { ApiClient, RequestOptions } from "./api.ts";

/**
 * Typed wrappers for every REST route of the contract: the operation registry's routes by operation
 * name (their paths and methods come from `src/operations/routes.ts`), the console's own by path. Writes wait out the daemon's queue and the
 * 90 s session hold budget; an SMS send also polls `send-status` (45 s by default) inside its session.
 */

const CONTROL_TIMEOUT_MS = 120_000;
/** A search for networks or nearby cells, or registering on a network: the router itself may take three minutes, and the session waits its turn first. */
const SLOW_CONTROL_TIMEOUT_MS = 240_000;
const SMS_SEND_TIMEOUT_MS = 180_000;

export type ThreadFilter = "all" | "unread" | "otp";

/** A router connection to test or save; fields left out keep the stored values. */
export interface ConnectionInput {
  url?: string;
  /** The router's brand, or `"auto"` to have FengSui tell it before anything else is sent. */
  family?: RouterFamilyChoice;
  username?: string;
  password?: string;
  /** Spend the router's last login attempt deliberately. */
  lastAttempt?: boolean;
  /** Trust the certificate with this SHA-256 fingerprint for the router (an HTTPS page with a certificate of its own). */
  certFingerprint?: string;
}

/** The writes this page has sent that the daemon has not answered yet. */
let unanswered = 0;
/**
 * Whether a write of this page is on its way. Nothing is read by itself meanwhile: a reading asked for
 * right behind a write reaches the router before the write's own readings do, and the lists that hang on
 * the switches it changed are then still being read when the write is answered.
 */
export const writing = (): boolean => unanswered > 0;
const sent = <T>(answer: Promise<T>): Promise<T> => {
  unanswered++;
  return answer.finally(() => {
    unanswered--;
  });
};

export function createEndpoints(api: ApiClient) {
  const control = { timeoutMs: CONTROL_TIMEOUT_MS };
  const slow = { timeoutMs: SLOW_CONTROL_TIMEOUT_MS };
  /**
   * A route of the operation registry: its method and path are the registry's, and a write carries
   * `confirm: true` (every write of the console follows its own confirmation or an explicit action of
   * yours). The console's own routes are written below.
   */
  const call = <T>(op: RestOperation, request: { body?: object; query?: string; options?: RequestOptions } = {}): Promise<T> => {
    const { method, path, write } = REST_ROUTES[op];
    const url = request.query === undefined ? path : `${path}?${request.query}`;
    if (method === "GET") return api.get<T>(url, request.options);
    if (!write) return api.post<T>(url, request.body ?? {}, request.options);
    return sent(api.post<T>(url, { ...request.body, confirm: true }, request.options));
  };
  return {
    // Only the version label reads it
    health: () => call<HealthResponse>("health", { options: { priority: "low" } }),
    authStatus: () => api.get<AuthStatusResponse>("/api/auth/status"),
    login: (password: string) => api.post<AuthLoginResponse>("/api/auth/login", { password }),
    setupLogin: (code: string, password: string) => api.post<AuthLoginResponse>("/api/setup/login", { code, password }),
    /** Without a password the reset code only signs in (for an owner who uses linked accounts only). */
    resetLogin: (code: string, password?: string) => api.post<AuthLoginResponse>("/api/auth/reset", password ? { code, password } : { code }),
    accessSignIn: () => api.post<AuthLoginResponse>("/api/auth/access"),
    openSignIn: () => api.post<AuthLoginResponse>("/api/auth/open"),
    signInSettings: () => api.get<SignInSettingsResponse>("/api/console/sign-in"),
    signInChange: (what: "github" | "oidc" | "access" | "access/link" | "identities/remove" | "password" | "open", body: object = {}) =>
      api.post<SignInSettingsResponse>(`/api/console/sign-in/${what}`, body),
    signInLinkGithub: (body: object = {}) => api.post<SignInLinkStartResponse>("/api/console/sign-in/github/link", body),
    signInLinkOidc: (body: object = {}) => api.post<SignInLinkStartResponse>("/api/console/sign-in/oidc/link", body),
    /** One click: GitHub registers a sign-in app for this console and hands its client ID and secret back. */
    signInCreateGithub: (body: object = {}) => api.post<SignInLinkStartResponse>("/api/console/sign-in/github/create", body),
    consoleSettings: () => api.get<ConsoleSettingsResponse>("/api/console"),
    testConnection: (body: ConnectionInput) => api.post<ConnectionTestResponse>("/api/console/cpe/test", body, control),
    saveConnection: (body: ConnectionInput) => api.post<SaveConnectionResponse>("/api/console/cpe", body, control),
    confirmReview: () => api.post<ConsoleSettingsResponse>("/api/console/review"),
    changePassword: (current: string, next: string) => api.post<ConsoleSettingsResponse>("/api/console/password", { current, next }),
    tokens: () => api.get<TokensResponse>("/api/console/tokens"),
    createToken: (body: { name: string; permissions: TokenPermission[]; lifetimeDays: number | null; redact: boolean }) => api.post<CreateTokenResponse>("/api/console/tokens", body),
    setTokenPermissions: (id: string, permissions: TokenPermission[]) => api.post<TokenPermissionsResponse>("/api/console/tokens/permissions", { id, permissions }),
    /** A new lifetime from now (`null`: until revoked), also for an expired token; its value stays. */
    setTokenLifetime: (id: string, lifetimeDays: number | null) => api.post<TokenPermissionsResponse>("/api/console/tokens/lifetime", { id, lifetimeDays }),
    /** The owner read what the console tells about a token. */
    readTokenNotice: (id: string, notice: TokenNotice) => api.post<TokenPermissionsResponse>("/api/console/tokens/notice", { id, notice }),
    setTokenMasking: (id: string, redact: boolean) => api.post<TokenMaskingResponse>("/api/console/tokens/masking", { id, redact }),
    revokeToken: (id: string) => api.post<RevokeTokenResponse>("/api/console/tokens/revoke", { id }),
    pairingCode: (group: boolean) => api.post<PairingCodeResponse>("/api/console/telegram/pairing-code", { group }),
    unlinkTelegram: () => api.post<{ ok: true; unlinked: number }>("/api/console/telegram/unlink-all"),
    telegramChats: () => api.get<TelegramChatsResponse>("/api/console/telegram/chats"),
    unlinkTelegramChat: (chatId: string) => api.post<TelegramChatsResponse>("/api/console/telegram/unlink", { chatId }),
    consoleSwitches: (body: { telegramReset?: boolean; metricsEnabled?: boolean | null }) => api.post<ConsoleSettingsResponse>("/api/console/switches", body),
    consoleHistoryPreview: (change: HistoryChange) => api.post<HistoryReview>("/api/console/history", { ...change, preview: true }, slow),
    consoleHistory: (change: HistoryChange, reviewId?: string) =>
      api.post<ConsoleSettingsResponse>("/api/console/history", { ...change, confirm: true, ...(reviewId ? { reviewId, confirmRemoval: true } : {}) }, slow),
    consoleBehaviour: (body: BehaviourOverrides) => api.post<ConsoleSettingsResponse>("/api/console/behaviour", body),
    audit: (limit = 200) => call<AuditResponse>("audit", { query: `limit=${limit}` }),
    deviceProfile: () => call<DeviceProfileResponse>("deviceProfile"),
    deviceReport: () => api.get<DeviceReportResponse>("/api/console/device-report"),
    experimental: () => api.get<ExperimentalWritesResponse>("/api/console/experimental"),
    setExperimental: (body: ExperimentalWriteRequest) => api.post<ExperimentalWritesResponse>("/api/console/experimental", body),
    agentTest: (body: AgentTestRequest) => api.post<AgentTestResponse>("/api/console/agent-test", body),
    logout: () => api.post<AuthLogoutResponse>("/api/auth/logout"),

    telemetry: () => call<TelemetryEndpointResponse>("telemetry"),
    refreshTelemetry: () => call<TelemetryRefreshResponse>("telemetryRefresh", { body: {}, options: control }),
    sessionStatus: (options?: RequestOptions) => call<SessionStatusResponse>("sessionStatus", { options }),
    accessSchedules: () => api.get<AccessScheduleResponse>("/api/console/access-schedules"),
    changeAccessSchedule: (change: import("../../../src/access-schedule.ts").AccessPlanChange) => {
      const fields = change.action === "create"
        ? { action: change.action, layer: change.layer, macAddress: change.macAddress, policy: change.policy, expectedRouter: change.expectedRouter, ...change.timing }
        : change;
      return sent(api.post<AccessScheduleResponse>("/api/console/access-schedules", { ...fields, confirm: true }));
    },
    yearReports: (choice?: string | number) => call<YearReportResponse>("yearReports", choice === undefined ? undefined : {
      query: typeof choice === "number" || choice === "auto" ? `year=${choice}` : `id=${encodeURIComponent(choice)}`,
    }),
    createYearReport: (year?: number) => api.post<YearReportSaved>("/api/console/year-reports", {
      action: "create", confirm: true, ...(year === undefined ? {} : { year }),
    }),
    deleteYearReport: (id: string) => api.post<{ ok: true }>("/api/console/year-reports", { action: "delete", id, confirm: true }),
    timeseries: (query: string, options?: RequestOptions) => call<TimeSeriesEndpointResponse>("timeseries", { query, options }),
    neighbors: () => call<NeighborsEndpointResponse>("neighbors"),
    scanNeighbors: () => call<NeighborsEndpointResponse & ReadNow>("neighborsScan", { body: {}, options: control }),
    /** The router's own scan, a write: its session may take 150 s and waits its turn first. */
    routerCellScan: () => call<NeighborScanResponse>("routerCellScan", { options: slow }),
    topology: () => call<TopologyEndpointResponse>("topology"),
    refreshTopology: () => call<TopologyEndpointResponse & ReadNow>("topologyRefresh", { body: {}, options: control }),
    settings: () => call<SettingsEndpointResponse>("settings"),
    refreshSettings: () => call<SettingsRefreshResponse>("settingsRefresh", { body: {}, options: control }),
    alerts: () => call<AlertsResponse>("alerts"),

    bandLock: (body: BandLockRequest) => call<LockStateResponse>("bandLock", { body, options: control }),
    cellLock: (body: CellLockRequest) => call<LockStateResponse>("cellLock", { body, options: control }),
    unlock: () => call<LockStateResponse>("unlock", { options: control }),
    reboot: () => call<RebootResponse>("reboot", { options: control }),
    reconnect: () => call<ReconnectResponse>("reconnect", { options: control }),
    security: (body: SecurityControlRequest) => call<SecurityControlResponse>("securitySwitches", { body, options: control }),
    wifi7: (body: Wifi7ControlRequest) => call<Wifi7ControlResponse>("wifi7", { body, options: control }),
    antenna: (mode: AntennaModeName) => call<AntennaControlResponse>("antenna", { body: { mode }, options: control }),
    mobileData: (enabled: boolean) => call<MobileDataControlResponse>("mobileData", { body: { enabled }, options: control }),
    resetBreaker: () => call<ResetBreakerResponse>("resetBreaker", { options: control }),
    pauseConnection: (minutes: number) => call<PauseConnectionResponse>("pauseConnection", { body: { minutes }, options: control }),
    resumeConnection: () => call<PauseConnectionResponse>("resumeConnection", { options: control }),

    // Cellular settings. A search for networks and a registration take the router minutes
    cellular: () => call<CellularEndpointResponse>("cellular"),
    refreshCellular: () => call<CellularEndpointResponse & ReadNow>("cellularRefresh", { body: {}, options: control }),
    networkMode: (mode: NetworkMode, fiveGMode?: FiveGMode) =>
      call<NetworkModeControlResponse>("networkMode", { body: { mode, ...(fiveGMode ? { fiveGMode } : {}) } satisfies Omit<NetworkModeRequest, "confirm">, options: control }),
    operatorScan: () => call<OperatorScanResponse>("operatorScan", { options: slow }),
    operator: (body: Omit<Extract<OperatorRequest, { mode: "auto" }>, "confirm"> | Omit<Extract<OperatorRequest, { mode: "manual" }>, "confirm">) => call<OperatorControlResponse>("operatorSelect", { body, options: slow }),
    simSlot: (slot: SimSlotRef) => call<SimSlotControlResponse>("simSlot", { body: { kind: slot.kind, index: slot.index } satisfies Omit<SimSlotRequest, "confirm">, options: control }),
    simPin: (action: NonNullable<SimPinRequest["action"]>, pin: string) => call<SimPinControlResponse>("simPin", { body: { action, pin }, options: control }),
    airplaneMode: (enabled: boolean) => call<AirplaneModeControlResponse>("airplaneSwitch", { body: { enabled } satisfies Omit<CellularSwitchRequest, "confirm">, options: control }),
    roaming: (enabled: boolean) => call<RoamingControlResponse>("roaming", { body: { enabled } satisfies Omit<CellularSwitchRequest, "confirm">, options: control }),
    apn: (body: Omit<Extract<ApnRequest, { mode: "auto" }>, "confirm"> | Omit<Extract<ApnRequest, { mode: "manual" }>, "confirm">) => call<ApnControlResponse>("apn", { body, options: control }),
    dataLimit: (body: Omit<DataLimitRequest, "confirm">) => call<DataLimitControlResponse>("dataLimit", { body, options: control }),
    trafficReset: () => call<TrafficResetResponse>("trafficReset", { options: control }),
    ussd: (body: Omit<Extract<UssdSendRequest, { code: string }>, "confirm"> | { action: "cancel" }) => call<UssdResponse>("ussd", { body, options: control }),

    accessControl: () => call<AccessControlEndpointResponse>("accessControlView"),
    refreshAccessControl: () => call<AccessControlEndpointResponse & ReadNow>("accessControlRefresh", { body: {}, options: control }),
    lanSettings: (section: LanSection) => call<LanSettingsResponse>("lanSettings", { body: { section }, options: control }),
    ipFilter: (body: Omit<IpChange, "section"> & { confirm: true }) => call<LanChangeResponse>("ipFilter", { body, options: control }),
    domainFilter: (body: Omit<DomainChange, "section"> & { confirm: true }) => call<LanChangeResponse>("domainFilter", { body, options: control }),
    portForward: (body: Omit<ForwardChange, "section"> & { confirm: true }) => call<LanChangeResponse>("portForward", { body, options: control }),
    sipAlg: (body: Omit<SipChange, "section"> & { confirm: true }) => call<LanChangeResponse>("sipAlg", { body, options: control }),
    deviceNickname: (body: NicknameChange & { confirm: true }) => call<NicknameResult & { ok: true }>("deviceNickname", { body, options: control }),
    dhcpReservation: (body: ReservationChange & { confirm: true }) => call<LanChangeResponse>("dhcpReservation", { body, options: control }),
    firewallDeviceAccess: (body: WifiDeviceAccessRequest & { expectedMode?: "allow" | "deny" }) => call<AccessControlChangeResponse>("firewallDeviceAccess", { body, options: control }),
    firewallMacFilter: (body: FirewallMacFilterRequest) => call<AccessControlChangeResponse>("firewallMacFilter", { body, options: control }),
    wifiAccess: (body: WifiDeviceAccessRequest) => call<AccessControlChangeResponse>("wifiAccess", { body, options: control }),
    wifiMacFilter: (body: WifiMacFilterRequest) => call<AccessControlChangeResponse>("wifiMacFilter", { body, options: control }),
    timeRule: (body: TimeRuleRequest) => call<AccessControlChangeResponse>("timeRule", { body, options: control }),

    smsStatus: () => call<SmsStatusResponse>("smsStatus"),
    smsForwarding: () => call<SmsForwardingResponse>("smsForwarding"),
    changeSmsForwarding: (body: ForwardingChange) => call<SmsForwardingResponse>("changeSmsForwarding", { body }),
    smsCountries: () => call<SmsCountriesResponse>("smsCountries"),
    smsThreads: (filter: ThreadFilter, search: string, limit = 500) =>
      call<SmsThreadsResponse>("smsThreads", { query: new URLSearchParams({ filter, search: search.slice(0, 100), limit: String(limit) }).toString() }),
    smsThread: (key: string) => call<SmsThreadResponse>("smsThread", { query: new URLSearchParams({ key }).toString() }),
    smsContacts: (search = "", limit = 5000) =>
      call<SmsContactsResponse>("contacts", { query: new URLSearchParams({ search: search.slice(0, 100), limit: String(limit) }).toString() }),
    smsPreview: (body: SmsPreviewRequest) => call<SmsPreviewResponse>("smsPreview", { body }),
    smsSend: (body: SmsSendRequest) => call<SmsSendResponse>("smsSend", { body, options: { timeoutMs: SMS_SEND_TIMEOUT_MS } }),
    smsRead: (body: SmsReadRequest) => call<SmsReadResponse>("smsMarkRead", { body, options: control }),
    smsDelete: (uids: string[]) => call<SmsDeleteResponse>("smsDelete", { body: { uids }, options: control }),
    smsTrash: () => call<SmsTrashResponse>("smsTrash"),
    smsRestore: (uids: string[]) => call<SmsRestoreResponse>("smsRestore", { body: { uids } }),
    smsPurge: (body: { uids: string[] } | { all: true }) => call<SmsPurgeResponse>("smsPurge", { body }),
    smsSync: (mode: "full" | "incremental" = "full") => call<SmsSyncResponse>("smsSync", { body: { mode }, options: control }),
    contactUpsert: (body: ContactUpsertRequest) => call<ContactUpsertResponse>("contactUpsert", { body }),
    contactDelete: (id: string) => call<ContactDeleteResponse>("contactDelete", { body: { id } }),
    importVcf: (vcf: string) => call<VcardImportResponse>("contactImport", { body: { vcf }, options: { timeoutMs: 60_000 } }),
  };
}

export type Endpoints = ReturnType<typeof createEndpoints>;
