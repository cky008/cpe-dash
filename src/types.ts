export type EncryptionType = 1 | 2 | 3;

export type SupportedLocale = "zh-CN" | "en";

export interface AppConfig {
  cpeUrl: string;
  cpeUsername: string;
  cpePassword: string;
  /**
   * `CPE_ALLOW_LEGACY_LOGIN_AFTER_SCRAM` (default `false`): the console's connection test may look for a
   * legacy login method although this router has logged in with SCRAM before. Only for a router that
   * was replaced by an older model at the same address; the background keeps to SCRAM either way.
   */
  cpeAllowLegacyLoginAfterScram: boolean;
  /**
   * `CPE_REQUIRE_ECC_SIGNATURE` (default `true`): once the router has signed its encryption key at a
   * login, a login that hands it over unsigned is ended (logged out) instead of trusted.
   */
  cpeRequireEccSignature: boolean;
  /**
   * `CPE_ALLOW_PLAINTEXT_LOGIN` (default `false`): a router whose login page asks for its password
   * Base64-encoded (the password itself, readable on the network) may be sent it that way.
   */
  cpeAllowPlaintextLogin: boolean;
  /**
   * Canonical IANA zone from `TZ` (e.g. `Europe/Dublin`), or `null` when unset. `.env` values never
   * reach `process.env` on their own, so the CLI applies it (it stamps the `<Date>` of sent SMS).
   */
  timeZone: string | null;
  dataEncryptionKey: string;
  apiToken: string;
  /** Optional Bearer token for reads only (REST GETs, read refreshes, SSE, read-only MCP tools); `""` = off. */
  apiTokenReadonly: string;
  trustedProxies: string[];
  allowedHosts: string[];
  webEnabled: boolean;
  webPort: number;
  webHost: string;
  /**
   * `TLS_CERT_FILE` / `TLS_KEY_FILE` (PEM): serve the console over HTTPS on `WEB_PORT`. Plain HTTP on
   * that port then answers only loopback clients (the health check, the CLI); others are sent to HTTPS.
   * `null` when unset: plain HTTP as before.
   */
  tls: { certFile: string; keyFile: string } | null;
  defaultLocale: SupportedLocale;
  mcpHttpEnabled: boolean;
  mcpAllowMutations: boolean;
  /**
   * `MCP_ALLOW_ACCESS_CONTROL` (default `false`): expose the MCP tools that cut devices off (Wi-Fi
   * block / unblock, MAC filter changes, internet time rules). Reading the state is always available.
   */
  mcpAllowAccessControl: boolean;
  /** `MCP_ALLOW_EXPERIMENTAL`: AI agents may turn experimental writes off or back on (they are on by default on every model) and test them. */
  mcpAllowExperimental: boolean;
  /**
   * The serve daemon's Streamable HTTP endpoint that `cpe-dash mcp` (the stdio bridge) forwards to:
   * `MCP_DAEMON_URL`, or `http://127.0.0.1:<WEB_PORT>/mcp` (the bound `WEB_HOST` when it is specific).
   */
  mcpDaemonUrl: string;
  /** Broadcast signed LAN beacons so a second daemon for the same CPE (another host) goes on standby. */
  peerDiscoveryEnabled: boolean;
  peerDiscoveryPort: number;
  sseHeartbeatMs: number;
  sseMaxClients: number;
  historyRetentionHours: number;
  stateFlushIntervalMs: number;
  rateLimitWindowMs: number;
  rateLimitMaxAuthFailures: number;
  sessionTtlMs: number;
  sessionIdleMs: number;
  staticDir: string;
  redactSensitiveInApi: boolean;
  pollIntervalMs: number;
  neighborScanIntervalMs: number;
  requestTimeoutMs: number;
  respectBrowserSession: boolean;
  stateFile: string;
  cpeHarPath: string;
  smsEnabled: boolean;
  defaultCountryCode: string;
  smsFile: string;
  contactsFile: string;
  smsFullSyncIntervalMs: number;
  smsSeedExistingOnStart: boolean;
  smsAutoMarkRead: boolean;
  /** Days a deleted SMS stays in Recently deleted (`SMS_TRASH_RETENTION_DAYS`, 0–365, default 30; `0`: deleted for good at once). */
  smsTrashRetentionDays: number;
  smsSendStatusTimeoutMs: number;
  telegramBotToken: string;
  telegramChatIds: string[];
  /**
   * Who may act in each group TELEGRAM_CHAT_IDS lists (`-100123:456789`, a chat and a user ID; the chat
   * repeated for more users). A group listed with no one only receives notifications.
   */
  telegramGroupMembers: Record<string, string[]>;
  telegramApiBase: string;
  telegramStateFile: string;
  webhookUrl: string;
  webhookSecret: string;
  alertsEnabled: boolean;
  alertNotifyMinSeverity: "info" | "warning" | "critical";
  alertRsrpThresholdDbm: number;
  alertSinrThresholdDb: number;
  /** `ALERT_BATTERY_LOW_PERCENT` (0–100, default 20; `0` = off): a router on battery at or below this charge raises `BATTERY_LOW`. */
  alertBatteryLowPercent: number;
  /**
   * `LOCK_ROLLBACK_AFTER_MIN` in ms (`0` = off, the default): clear every lock when the WAN is still
   * down this long after a band or cell lock (an automatic router write, so opt-in).
   */
  lockRollbackAfterMs: number;
  /** LOCK_WAN_CHECK: use the host's route during a watched lock if WAN is missing or down. */
  lockWanCheck: boolean;
  /**
   * `WAN_PROBE_URL` (empty = off, the default): an http(s) address checked once a minute; three failed checks in
   * a row make self-healing treat the WAN as down even while the router reports itself connected.
   */
  wanProbeUrl: string;
  /**
   * `WAN_AUTO_RECONNECT_AFTER_MIN` in ms (`0` = off, the default): redial a WAN down this long, then
   * after 10 / 30 / 60 min, at most 4 times in 24 h; never a reboot.
   */
  wanReconnectAfterMs: number;
  /** `METRICS_ENABLED` (default `false`): serve `GET /metrics`; the console's switch overrides it. */
  metricsEnabled: boolean;
  /** Encrypted console settings (router connection, login, tokens), next to STATE_FILE. */
  settingsFile: string;
  /** Encrypted audit log, next to STATE_FILE. */
  auditFile: string;
  /** The time series' own encrypted file (`timeseries.json`), next to STATE_FILE. */
  timeseriesFile: string;
  /** Encrypted year-in-review snapshots, kept until the owner deletes them. */
  yearReportsFile: string;
  /** `none` hides SMS tools, `read` exposes read-only tools, `full` adds send / read / delete / contacts. */
  mcpSmsAccess: "none" | "read" | "full";
  /** `known`: MCP may only text contacts or numbers previously messaged; `any`: no recipient restriction. */
  mcpSmsSendPolicy: "known" | "any";
  mcpSmsSendLimitPerHour: number;
  /** `MCP_USSD_CODES`: the only USSD codes a token or an agent may start a session with (empty: every code but supplementary-service ones). */
  mcpUssdCodes: string[];
  /** `MCP_USSD_LIMIT_PER_HOUR` (default 5): USSD codes and answers a token or an agent may send in an hour; `0` stops them. */
  mcpUssdLimitPerHour: number;
}

/** The client's half of the key exchange and the shared key; the private scalar never leaves `generateEccSession`. */
export interface EccSessionKeys {
  clientPubHex: string;
  shareKeyHex: string;
}

export interface ScramProof {
  clientProofHex: string;
  expectedServerSig: string;
  serverKey: Buffer;
}

export interface ParsedXmlError {
  code: string;
  message: string;
  remainCount: number | null;
  waitTime: number | null;
}

export interface CpeLoginState {
  state: string;
  isLoggedInElsewhere: boolean;
  isLocked: boolean;
  remainWaitTime: number;
  /** `null` when the router names none. */
  passwordType: string | null;
  firstLogin: string;
}

export interface CircuitBreakerState {
  tripped: boolean;
  code: string | null;
  reason: string | null;
  trippedAtIso: string | null;
  remainCount?: number | null;
  waitTime?: number | null;
  passwordFingerprintHex?: string | null;
}

export type SessionExecutionOutcome<T> =
  | {
      status: "ok";
      value: T;
      holdMs: number;
    }
  | {
      status: "yielded";
      layer: 1 | 2;
      stateCode: string;
      messageZh: string;
      messageEn: string;
    };

export interface SessionTelemetry {
  lastSessionHoldMs: number | null;
  totalSessionsCompleted: number;
  browserYieldCount: number;
  circuitBreaker: CircuitBreakerState;
}

export interface FieldFormatObservation {
  tag: string;
  present: boolean;
  byteLength: number;
  encodingHint: "empty" | "decimal" | "hex" | "prefixed-hex" | "band-label" | "unit-value" | "text";
}
