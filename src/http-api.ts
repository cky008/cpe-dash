import { type AccessControlSnapshot, accessGuardFromHosts } from "./access-control.ts";
import type { AgentTestService } from "./agent-test-service.ts";
import type {
  AccessControlChangeResponse,
  AccessControlEndpointResponse,
  AlertsResponse,
  ApiErrorEnvelope,
  AuditResponse,
  CellularEndpointResponse,
  DeviceProfileResponse,
  HealthResponse,
  NeighborsEndpointResponse,
  PauseConnectionResponse,
  ReadNow,
  ResetBreakerResponse,
  SessionStatusResponse,
  SettingsEndpointResponse,
  SettingsRefreshResponse,
  SseInitialSnapshot,
  TelegramChatRecord,
  TelemetryEndpointResponse,
  TelemetryRefreshResponse,
  TimeSeriesEndpointResponse,
  TopologyEndpointResponse,
} from "./api-contract.ts";
import { type AuditActor, type AuditLog, runAsActor } from "./audit-log.ts";
import type { BehaviourValues } from "./behaviour-settings.ts";
import type { ConsoleSettings } from "./console-settings.ts";
import { restControlHandlers } from "./control-handlers.ts";
import type { FengSuiCore } from "./core.ts";
import { deviceReportOf } from "./core.ts";
import type { AccessControlResult } from "./cpe-controls.ts";
import { ON_DEMAND_REFRESH_MIN_GAP_MS } from "./cpe-monitor.ts";
import { deviceSupportRow } from "./device-catalog.ts";
import { deviceProfileOf } from "./device-profile.ts";
import { VERIFIED_FIRMWARE, verifiedFeatureReports } from "./firmware.ts";
import type { CredentialVerdict } from "./http-auth.ts";
import { readYearReports } from "./year-reading.ts";
import { SettingsHttpRoutes } from "./http-settings.ts";
import type { NotificationHub } from "./notify/hub.ts";
import { type ApiOperation, type OperationHandlers, apiOperation, runOperation } from "./operations/registry.ts";
import { maskMacTail } from "./privacy-mask.ts";
import { refusalOf, restEnvelopeOf } from "./refusal.ts";
import { lanForOutput, lanResultForOutput, macsForOutput, accessControlForOutput, auditForOutput, telemetryForOutput, topologyForOutput } from "./redact.ts";
import { sanitizeDeviceProfile } from "./sanitize.ts";
import { CpeNotConfiguredError } from "./scheduler.ts";
import { SELF_HEAL_OFF, type SelfHealStatus } from "./self-heal-status.ts";
import { SmsHttpRoutes } from "./sms/http-routes.ts";
import type { SmsService } from "./sms/service.ts";
import type { SseEventBus } from "./sse-bus.ts";
import { BUILD_INFO, FENGSUI_VERSION } from "./version.ts";

/**
 * The REST API behind the sign-in: every registered operation's handler (the routes and their input
 * checks are the operation registry's), the SMS and console routes, how a refusal becomes a status
 * and an envelope, the event stream's first snapshot and the liveness answer. No `node:http`: the
 * daemon's HTTP server calls it once it has authenticated a request (src/http-server.ts), and the live
 * demo calls it from the page (web/src/demo/transport.ts), so both answer with the same code.
 */

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseQueryNullProto(searchParams: URLSearchParams): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  for (const [k, v] of searchParams.entries()) {
    if (!k || FORBIDDEN_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

/** One request as the transport hands it over: what was asked, how to read its body, how to answer. */
export interface ApiExchange {
  /** Upper case. */
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  /**
   * The JSON body as an object (a `HttpPayloadError` when it is too large, not JSON or not an object).
   * Functions, not methods: the routes are handed them unbound.
   */
  readJsonBody: (maxBytes?: number) => Promise<Record<string, unknown>>;
  sendJson: (statusCode: number, body: unknown, headers?: Record<string, string>) => void;
}

/** Who asks, as the transport authenticated them. */
export interface ApiCaller {
  /** Mask identifiers: a Bearer caller whose token says so (the console gets plain values and reveals on screen). */
  redact: boolean;
  clientIp: string;
  /** The sign-in limiter's bucket of the caller's address. */
  bucketKey: string;
  /** The console session asking (`null`: a Bearer token); the console's own routes answer only a session. */
  sessionId: string | null;
  /** Check a console password through the caller's sign-in limiter (a password change asks for the current one). */
  checkPassword(candidate: string): Promise<CredentialVerdict>;
  /**
   * Who the audit log names: set as each handler starts, once the body is read (a page's stand-in for
   * `AsyncLocalStorage` keeps a caller only until the first `await`; the daemon's keeps it throughout).
   */
  actor: AuditActor;
}

/** What a protected route's handler gets besides its checked input. */
interface ApiCall {
  redact: boolean;
  clientIp: string;
  searchParams: URLSearchParams;
  /** The body said `confirm: true`. */
  confirm: boolean;
}

export interface FengSuiApiOptions {
  accessTimers?: import("./access-timers.ts").AccessTimers;
  core: FengSuiCore;
  /** The console login, Bearer tokens and router connection (`/api/console/*`). */
  settings: ConsoleSettings;
  /** Closes the event streams of a revoked token or ended session. */
  sseBus: SseEventBus;
  /** Enables `/api/sms/*`; when absent those routes answer `404 SMS_DISABLED`. */
  sms?: SmsService | null;
  audit?: AuditLog | null;
  notificationHub?: NotificationHub | null;
  /** What WAN self-healing will do next, for `GET /api/session/status` (default: off). */
  selfHealStatus?: (() => SelfHealStatus) | null;
  /** The AI agent test at one click (FengSui settings → Device). */
  agentTest?: AgentTestService | null;
  /** METRICS_ENABLED from `.env`, used while the console has not set its own choice. */
  metricsFromEnv?: boolean;
  /** What `.env` says for the behaviour settings (it can be reloaded, hence a function). */
  behaviourFromEnv?: () => BehaviourValues;
  /** The behaviour settings in force changed in the console (AI switches, self-heal, alerts, SMS behaviour). */
  onBehaviourChanged?: ((values: BehaviourValues) => void) | null;
  /** The first router connection was saved during setup: start the background work. */
  onConnectionReady?: () => void;
  /** Unlink every Telegram chat linked with /auth (`null` without a bot). */
  unlinkTelegram?: (() => number) | null;
  /** Unlink the Telegram chats a revoked token linked with /auth (`null` without a bot). */
  unlinkTelegramToken?: ((tokenId: string) => number) | null;
  /** Every Telegram chat the bot reaches, for FengSui settings → Telegram (`null` without a bot). */
  telegramChats?: (() => TelegramChatRecord[]) | null;
  /** Unlink one Telegram chat linked with /auth (`null` without a bot). */
  unlinkTelegramChat?: ((chatId: string) => boolean) | null;
  /** The bot's @username once known, for the `/auth@bot CODE` a group needs. */
  telegramUsername?: () => string | null;
  /**
   * `/api/session/reset-breaker` first re-reads the process's configuration: the daemon reloads `.env`
   * and re-encrypts its stores under the key it names (src/cli.ts). Absent: there is nothing to re-read.
   */
  reloadConfig?: (() => Promise<void>) | null;
}

/** The console sessions the transport keeps (the daemon's sign-in guard); none until one is attached. */
export interface ApiSessions {
  /** End every console session but `keepSessionId`; the ended sessions' ids. */
  revokeAllSessionsExcept(keepSessionId: string | null): string[];
}

/**
 * A task that has held the router queue this long is stuck: each is one session at most, and the
 * longest a session may be held (a write waiting for an operator scan, 250 s) plus a login and the
 * router's timeouts stays far below it.
 */
export const SCHEDULER_STUCK_AFTER_MS = 10 * 60_000;

export class FengSuiApi {
  readonly core: FengSuiCore;
  readonly sms: SmsService | null;
  readonly notificationHub: NotificationHub | null;
  readonly startedAtMs: number;
  readonly #opts: FengSuiApiOptions;
  readonly #smsRoutes: SmsHttpRoutes | null;
  readonly #consoleRoutes: SettingsHttpRoutes;
  readonly #handlers: OperationHandlers<ApiOperation, ApiCall>;
  #sessions: ApiSessions | null = null;

  constructor(options: FengSuiApiOptions) {
    this.#opts = options;
    this.core = options.core;
    this.sms = options.sms ?? null;
    this.notificationHub = options.notificationHub ?? null;
    this.startedAtMs = Date.now();
    this.#smsRoutes = this.sms ? new SmsHttpRoutes(this.sms) : null;
    const { core, sseBus } = options;
    const unlinkTelegram = options.unlinkTelegram ?? null;
    this.#consoleRoutes = new SettingsHttpRoutes({
      accessTimers: options.accessTimers,
      history: core.monitor,
      reports: core.reports && { archive: core.reports, monitor: core.monitor },
      settings: options.settings,
      scheduler: core.scheduler,
      audit: options.audit ?? null,
      metricsFromEnv: options.metricsFromEnv ?? false,
      ...(options.behaviourFromEnv ? { behaviourFromEnv: options.behaviourFromEnv } : {}),
      onBehaviourChanged: (values) => options.onBehaviourChanged?.(values),
      telegramConfigured: unlinkTelegram !== null,
      onConnectionReady: options.onConnectionReady ?? (() => undefined),
      revokeSessions: (keep: string | null) => this.revokeSessionsExcept(keep),
      disconnectToken: (tokenId: string) => sseBus.disconnectByTokenId(tokenId),
      unlinkTelegram: () => unlinkTelegram?.() ?? 0,
      unlinkTelegramToken: (tokenId: string) => options.unlinkTelegramToken?.(tokenId) ?? 0,
      telegramChats: () => options.telegramChats?.() ?? [],
      unlinkTelegramChat: (chatId: string) => options.unlinkTelegramChat?.(chatId) ?? false,
      telegramUsername: options.telegramUsername ?? (() => null),
      onDeviceProbe: (probe) => void core.monitor.recordDeviceProbe(probe),
      deviceReport: () => deviceReportOf(core),
      agentTest: options.agentTest ?? null,
    });
    this.#handlers = this.#buildHandlers();
  }

  /** The transport's console sessions, which a password change ends (all but the one that asked). */
  attachSessions(sessions: ApiSessions): void {
    this.#sessions = sessions;
  }

  /** End every console session but `keep` and close their event streams. */
  revokeSessionsExcept(keep: string | null): void {
    for (const id of this.#sessions?.revokeAllSessionsExcept(keep) ?? []) this.#opts.sseBus.disconnectBySessionId(id);
  }

  /** `GET /api/health`: answered before any sign-in. */
  health(): HealthResponse {
    const busyMs = this.core.scheduler.busyForMs();
    return {
      ok: busyMs === null || busyMs <= SCHEDULER_STUCK_AFTER_MS,
      service: "cpe-dash",
      codename: "FengSui",
      version: FENGSUI_VERSION,
      build: BUILD_INFO,
      uptimeSec: Math.floor((Date.now() - this.startedAtMs) / 1000),
      busySec: busyMs === null ? null : Math.floor(busyMs / 1000),
    };
  }

  /** The event stream's `hello`: what the console draws before the first event. */
  hello(redact: boolean, smsAllowed: boolean): SseInitialSnapshot {
    const { core } = this;
    return {
      schedulerStatus: core.scheduler.getStatus(),
      avoidance: core.scheduler.getAvoidanceState(),
      telemetry: telemetryForOutput(core.monitor.getCachedTelemetry(), redact),
      lockState: core.controls.getPersistedLockState(),
      lockVerification: core.controls.getLockVerification(),
      sms: smsAllowed ? (this.sms?.getStatus() ?? null) : null,
    };
  }

  /** Answer one authenticated request: a registered route, the SMS routes or (for a console session) the console's own. */
  async dispatch(exchange: ApiExchange, caller: ApiCaller): Promise<void> {
    const { method, pathname, searchParams } = exchange;
    try {
      if (pathname === "/api/sms" || pathname.startsWith("/api/sms/")) {
        await this.#dispatchSms(exchange, caller.actor);
        return;
      }
      if ((pathname === "/api/console" || pathname.startsWith("/api/console/")) && caller.sessionId !== null) {
        const handled = await this.#consoleRoutes.handle(
          { method, pathname, query: parseQueryNullProto(searchParams), readJsonBody: exchange.readJsonBody, sendJson: exchange.sendJson },
          caller.sessionId,
          (candidate) => caller.checkPassword(candidate),
          caller.clientIp
        );
        if (!handled) exchange.sendJson(404, { ok: false, errorCode: "NOT_FOUND", message: `Unknown ${method} endpoint ${pathname}` });
        return;
      }
      const call: ApiCall = { redact: caller.redact, clientIp: caller.clientIp, searchParams, confirm: false };
      // The daemon's data (no router session): a GET's input is its query string
      if (method === "GET") {
        const op = apiOperation("GET", pathname);
        if (op === null) {
          exchange.sendJson(404, { ok: false, errorCode: "NOT_FOUND", message: `Unknown GET endpoint ${pathname}` });
          return;
        }
        exchange.sendJson(200, await runAsActor(caller.actor, () => runOperation(this.#handlers, op, parseQueryNullProto(searchParams), call)));
        return;
      }
      if (method !== "POST") {
        exchange.sendJson(405, { ok: false, errorCode: "METHOD_NOT_ALLOWED", message: `Method ${method} not allowed on ${pathname}` });
        return;
      }
      // A POST's body is read before its route is looked up: an unknown route still refuses a malformed body
      const body = await exchange.readJsonBody();
      const op = apiOperation("POST", pathname);
      if (op === null) {
        exchange.sendJson(404, { ok: false, errorCode: "NOT_FOUND", message: `Unknown POST endpoint ${pathname}` });
        return;
      }
      exchange.sendJson(200, await runAsActor(caller.actor, () => runOperation(this.#handlers, op, body, { ...call, confirm: body["confirm"] === true }), caller.clientIp));
    } catch (err) {
      const [status, envelope] = this.#refusal(err);
      exchange.sendJson(status, envelope);
    }
  }

  /** Delegate `/api/sms/*` to the SMS route module (errors bubble to the shared mapping). */
  async #dispatchSms(exchange: ApiExchange, actor: AuditActor): Promise<void> {
    const { method, pathname } = exchange;
    if (!this.#smsRoutes) {
      exchange.sendJson(404, { ok: false, errorCode: "SMS_DISABLED", message: "SMS features are disabled (SMS_ENABLED=false)" });
      return;
    }
    if (method !== "GET" && method !== "POST") {
      exchange.sendJson(405, { ok: false, errorCode: "METHOD_NOT_ALLOWED", message: `Method ${method} not allowed on ${pathname}` });
      return;
    }
    const handled = await this.#smsRoutes.handle({
      method,
      pathname,
      query: parseQueryNullProto(exchange.searchParams),
      readJsonBody: exchange.readJsonBody,
      sendJson: (statusCode, body) => exchange.sendJson(statusCode, body),
    }, actor);
    if (!handled) exchange.sendJson(404, { ok: false, errorCode: "NOT_FOUND", message: `Unknown ${method} endpoint ${pathname}` });
  }

  /** The status and envelope a request that threw answers with: the shared refusal table (refusal.ts), and a router failure otherwise. */
  #refusal(err: unknown): [number, ApiErrorEnvelope] {
    const refusal = refusalOf(err, { avoidance: () => this.core.scheduler.getAvoidanceState() });
    if (refusal) return [refusal.status, restEnvelopeOf(refusal)];
    return [502, { ok: false, errorCode: "CPE_UPSTREAM_ERROR", message: err instanceof Error ? err.message : String(err) }];
  }

  /** What each route of the protected API answers (200); a refusal is thrown and mapped in `#refusal`. */
  #buildHandlers(): OperationHandlers<ApiOperation, ApiCall> {
    const { core } = this;
    const selfHealStatus = (): SelfHealStatus => this.#opts.selfHealStatus?.() ?? SELF_HEAL_OFF;
    const accessRequest = (call: ApiCall, change: { expectedRouter?: string; expectedRevision?: string }) =>
      ({ requesterIp: call.clientIp, confirm: call.confirm, expectedRouter: change.expectedRouter, expectedRevision: change.expectedRevision });
    return {
      // Strictly side-effect-free reads (from the cache / the ring buffer)
      telemetry: (_input, call) =>
        ({
          ok: true,
          schedulerStatus: core.scheduler.getStatus(),
          lockState: core.controls.getPersistedLockState(),
          lockVerification: core.controls.getLockVerification(),
          telemetry: telemetryForOutput(core.monitor.getCachedTelemetry(), call.redact),
          recentAlerts: core.scheduler.getRecentAlerts(),
        }) satisfies TelemetryEndpointResponse,
      yearReports: (query, call) => readYearReports(core.reports, core.monitor, query, call.redact),
      timeseries: async (window) => ({ ok: true, ...await core.monitor.readTimeSeries(window) }) satisfies TimeSeriesEndpointResponse,
      neighbors: () => ({ ok: true, schedulerStatus: core.scheduler.getStatus(), neighbors: core.monitor.getCachedNeighbors() }) satisfies NeighborsEndpointResponse,
      topology: (_input, call) => ({ ok: true, schedulerStatus: core.scheduler.getStatus(), topology: topologyForOutput(core.monitor.getCachedTopology(), call.redact) }) satisfies TopologyEndpointResponse,
      settings: () =>
        ({
          ok: true,
          schedulerStatus: core.scheduler.getStatus(),
          lockState: core.controls.getPersistedLockState(),
          lockVerification: core.controls.getLockVerification(),
          settings: core.monitor.getCachedSettings(),
        }) satisfies SettingsEndpointResponse,
      accessControlView: (_input, call) => this.#accessControlView(core.monitor.getCachedAccessControl(), call) satisfies AccessControlEndpointResponse,
      cellular: () => ({ ok: true, schedulerStatus: core.scheduler.getStatus(), cellular: core.monitor.getCachedCellular() }) satisfies CellularEndpointResponse,
      sessionStatus: () => ({
        ok: true, status: core.scheduler.getStatus(), selfHeal: selfHealStatus(),
        lockState: core.controls.getPersistedLockState(), lockVerification: core.controls.getLockVerification(),
      }) satisfies SessionStatusResponse,
      deviceProfile: () => {
        // Identity and capabilities carry no identifier, so every caller gets the same answer; tokens and
        // agents read it too, so it takes the device report's second pass as well
        const probe = core.monitor.getDeviceProbe();
        // The row goes by the brand and model the gate goes by (a probe that named no model: the brand's defaults)
        const device = core.scheduler.device.snapshot();
        return {
          ok: true,
          profile: probe ? sanitizeDeviceProfile(deviceProfileOf(probe, device.family)) : null,
          verifiedFirmware: VERIFIED_FIRMWARE.map((entry) => ({ ...entry })),
          verifiedFeatureReports: verifiedFeatureReports(),
          // In the form of the brand's interface the gate goes by (the driver's report, else as the model is on record)
          support: probe || device.model ? deviceSupportRow(device.family, device.model ?? probe?.identity.model ?? null, device.model ? { variant: core.scheduler.device.variant } : {}) : null,
        } satisfies DeviceProfileResponse;
      },
      alerts: () => ({ ok: true, alerts: core.scheduler.getRecentAlerts(), notifications: this.notificationHub?.getStats() ?? null }) satisfies AlertsResponse,
      audit: (_input, call) => {
        const limit = Number.parseInt(call.searchParams.get("limit") ?? "200", 10);
        const entries = this.#opts.audit?.list(Number.isFinite(limit) ? limit : 200) ?? [];
        return { ok: true, entries: auditForOutput(entries, call.redact) } satisfies AuditResponse;
      },

      // Read sessions now
      telemetryRefresh: async (_input, call) => {
        const telemetry = await core.monitor.refreshTelemetry({ reuseWithinMs: ON_DEMAND_REFRESH_MIN_GAP_MS });
        return { ok: true, fresh: telemetry !== null, schedulerStatus: core.scheduler.getStatus(), telemetry: telemetryForOutput(telemetry ?? core.monitor.getCachedTelemetry(), call.redact) } satisfies TelemetryRefreshResponse;
      },
      neighborsScan: async () => {
        const neighbors = await core.monitor.refreshNeighbors();
        return { ok: true, fresh: neighbors !== null, schedulerStatus: core.scheduler.getStatus(), neighbors: neighbors ?? core.monitor.getCachedNeighbors() } satisfies NeighborsEndpointResponse & ReadNow;
      },
      topologyRefresh: async (_input, call) => {
        const topology = await core.monitor.refreshTopology();
        return { ok: true, fresh: topology !== null, schedulerStatus: core.scheduler.getStatus(), topology: topologyForOutput(topology ?? core.monitor.getCachedTopology(), call.redact) } satisfies TopologyEndpointResponse & ReadNow;
      },
      settingsRefresh: async () => {
        const settings = await core.monitor.refreshSettings();
        return { ok: true, fresh: settings !== null, schedulerStatus: core.scheduler.getStatus(), settings: settings ?? core.monitor.getCachedSettings() } satisfies SettingsRefreshResponse;
      },
      accessControlRefresh: async (_input, call) => {
        const fresh = await core.monitor.refreshAccessControl();
        return { ...this.#accessControlView(fresh ?? core.monitor.getCachedAccessControl(), call), fresh: fresh !== null } satisfies AccessControlEndpointResponse & ReadNow;
      },
      cellularRefresh: async () => {
        const cellular = await core.monitor.refreshCellular();
        return { ok: true, fresh: cellular !== null, schedulerStatus: core.scheduler.getStatus(), cellular: cellular ?? core.monitor.getCachedCellular() } satisfies CellularEndpointResponse & ReadNow;
      },

      // The router's controls, and the cellular settings (network mode, operator, SIM slot and PIN, airplane mode, roaming, APN, data limit, USSD)
      ...restControlHandlers(core.controls),
      resetBreaker: async () => {
        await this.#opts.reloadConfig?.();
        // The router connection and the tokens live in the console store now, not in .env
        const cpe = this.#opts.settings.cpe;
        if (!cpe) throw new CpeNotConfiguredError();
        const breaker = await core.scheduler.reloadCredentialsAndResetBreaker(cpe.password, cpe.username, cpe.family);
        return { ok: true, circuitBreaker: breaker, status: core.scheduler.getStatus() } satisfies ResetBreakerResponse;
      },
      // The connection's pause: no session and no request until it ends
      pauseConnection: ({ minutes }) => ({ ok: true, pause: core.scheduler.pauseConnection(minutes), status: core.scheduler.getStatus() }) satisfies PauseConnectionResponse,
      resumeConnection: () => ({ ok: true, pause: core.scheduler.resumeConnection(), status: core.scheduler.getStatus() }) satisfies PauseConnectionResponse,

      // Devices' internet access
      lanSettings: async (section, call) => ({ ok: true, settings: lanForOutput(await core.monitor.readLanSettings(section), call.redact) }),
      ipFilter: async (change, call) => lanResultForOutput(await core.controls.setSecurityRules(change, { requesterIp: call.clientIp, confirm: call.confirm }), call.redact),
      domainFilter: async (change, call) => lanResultForOutput(await core.controls.setSecurityRules(change, { requesterIp: call.clientIp, confirm: call.confirm }), call.redact),
      portForward: async (change, call) => lanResultForOutput(await core.controls.setSecurityRules(change, { requesterIp: call.clientIp, confirm: call.confirm }), call.redact),
      sipAlg: async (change, call) => lanResultForOutput(await core.controls.setSecurityRules(change, { requesterIp: call.clientIp, confirm: call.confirm }), call.redact),
      deviceNickname: async (change, call) => ({ ok: true, ...await core.controls.setDeviceNickname(change, call.confirm) }),
      dhcpReservation: async (change, call) => lanResultForOutput(await core.controls.setDhcpReservation(change, { requesterIp: call.clientIp, confirm: call.confirm }), call.redact),
      firewallDeviceAccess: async (change, call) => this.#accessChange(await core.controls.setFirewallMacFilter(change, accessRequest(call, change)), call.redact),
      firewallMacFilter: async (change, call) => this.#accessChange(await core.controls.setFirewallMacFilter(change, accessRequest(call, change)), call.redact),
      wifiAccess: async (change, call) => this.#accessChange(await core.controls.setWifiAccess(change, accessRequest(call, change)), call.redact),
      wifiMacFilter: async (change, call) => this.#accessChange(await core.controls.setWifiAccess(change, accessRequest(call, change)), call.redact),
      timeRule: async (change, call) => this.#accessChange(await core.controls.manageTimeRule(change, accessRequest(call, change)), call.redact),
    };
  }

  #accessChange(result: AccessControlResult, redact: boolean): AccessControlChangeResponse {
    return {
      ok: true,
      accessControl: accessControlForOutput(result.accessControl, redact),
      changed: result.changed,
      ...(result.verified === undefined ? {} : { verified: result.verified }),
      alsoBlocked: macsForOutput(result.alsoBlocked, redact),
    };
  }

  /** Access-control snapshot plus the devices this caller's writes may not cut off. */
  #accessControlView(snapshot: AccessControlSnapshot | null, caller: { redact: boolean; clientIp: string }): AccessControlEndpointResponse {
    const hosts = this.core.monitor.getCachedTopology()?.hosts ?? [];
    const guard = accessGuardFromHosts(hosts, caller.clientIp);
    const macOf = (reason: "daemon-host" | "requester"): string | null => {
      const mac = guard.protectedDevices.find((d) => d.reason === reason)?.macAddress ?? null;
      return mac && caller.redact ? maskMacTail(mac) : mac;
    };
    return {
      ok: true,
      schedulerStatus: this.core.scheduler.getStatus(),
      accessControl: accessControlForOutput(snapshot, caller.redact),
      guard: { daemonHostMac: macOf("daemon-host"), requesterMac: macOf("requester") },
    };
  }
}
