import { CpeControlValidationError } from "./control-error.ts";

/**
 * Settings the web console can set over `.env`: agents testing the router, what tokens may send by
 * SMS, self-healing, alerts and SMS behaviour. Each is either set in the console or `null`, which follows `.env`, so nothing
 * changes on an upgrade until the owner changes it. No dependencies: the daemon, the console and the
 * online demo validate and show them with the same rules (ranges as `src/config.ts` reads `.env`).
 */

export type AgentSmsAccess = "none" | "read" | "full";
export type AlertSeverityFloor = "info" | "warning" | "critical";

export interface BehaviourValues {
  /** Agents may turn experimental writes off or back on and test them, on whichever model has them (with a token that may change the router). */
  agentExperimental: boolean;
  agentSmsSendPolicy: "known" | "any";
  agentSmsSendLimitPerHour: number;
  /** `0`: off. */
  lockRollbackAfterMin: number;
  lockWanCheck: boolean;
  /** `0`: off. */
  wanReconnectAfterMin: number;
  alertsEnabled: boolean;
  alertNotifyMinSeverity: AlertSeverityFloor;
  alertRsrpThresholdDbm: number;
  alertSinrThresholdDb: number;
  smsAutoMarkRead: boolean;
  /** Days a deleted SMS stays in Recently deleted, where it can be restored; `0`: deleted for good at once. */
  smsTrashDays: number;
  /** `+353` and the like; `""` takes the country from the SIM. */
  defaultCountryCode: string;
}

export type BehaviourKey = keyof BehaviourValues;
export type BehaviourOverrides = { [K in BehaviourKey]?: BehaviourValues[K] | null };

/**
 * The overrides as `settings.json` keeps them. `redactApi` was one masking switch for every token; each
 * token has its own now, so nothing sets it any more. It stays in the file: tokens from before take it
 * when the settings load, and an older version reading the file masks as it did.
 *
 * `agentWrites`, `agentAccessControl` and `agentSms` were switches over every token's MCP calls; a
 * token's permissions alone decide now. They stay as they are for a return to an older version, and
 * tell which tokens can do more through MCP than before (src/mcp-switches.ts).
 */
export type StoredBehaviour = BehaviourOverrides & { redactApi?: boolean; agentWrites?: boolean; agentAccessControl?: boolean; agentSms?: AgentSmsAccess };

/** The `.env` key each setting falls back to. */
export const BEHAVIOUR_ENV: Readonly<Record<BehaviourKey, string>> = {
  agentExperimental: "MCP_ALLOW_EXPERIMENTAL",
  agentSmsSendPolicy: "MCP_SMS_SEND_POLICY",
  agentSmsSendLimitPerHour: "MCP_SMS_SEND_LIMIT_PER_HOUR",
  lockRollbackAfterMin: "LOCK_ROLLBACK_AFTER_MIN",
  lockWanCheck: "LOCK_WAN_CHECK",
  wanReconnectAfterMin: "WAN_AUTO_RECONNECT_AFTER_MIN",
  alertsEnabled: "ALERTS_ENABLED",
  alertNotifyMinSeverity: "ALERT_NOTIFY_MIN_SEVERITY",
  alertRsrpThresholdDbm: "ALERT_RSRP_THRESHOLD_DBM",
  alertSinrThresholdDb: "ALERT_SINR_THRESHOLD_DB",
  smsAutoMarkRead: "SMS_AUTO_MARK_READ",
  smsTrashDays: "SMS_TRASH_RETENTION_DAYS",
  defaultCountryCode: "DEFAULT_COUNTRY_CODE",
};

const KEYS = Object.keys(BEHAVIOUR_ENV) as BehaviourKey[];

/** What an empty `.env` gives (the defaults of `src/config.ts`). */
export const DEFAULT_BEHAVIOUR: Readonly<BehaviourValues> = {
  agentExperimental: false,
  agentSmsSendPolicy: "known",
  agentSmsSendLimitPerHour: 10,
  lockRollbackAfterMin: 0,
  lockWanCheck: true,
  wanReconnectAfterMin: 0,
  alertsEnabled: true,
  alertNotifyMinSeverity: "warning",
  alertRsrpThresholdDbm: -110,
  alertSinrThresholdDb: 0,
  smsAutoMarkRead: false,
  smsTrashDays: 30,
  defaultCountryCode: "",
};

export const SMS_SEND_LIMIT_MAX = 1000;
export const SMS_TRASH_DAYS = { min: 0, max: 365 } as const;
export const LOCK_ROLLBACK_MIN = { min: 3, max: 1440 } as const;
export const WAN_RECONNECT_MIN = { min: 1, max: 1440 } as const;
/** 3GPP TS 36.133 reports RSRP from -140 to -44 dBm. */
export const RSRP_THRESHOLD = { min: -140, max: -44 } as const;
export const SINR_THRESHOLD = { min: -20, max: 40 } as const;

/** What `.env` says, from the parsed config (minutes rather than the config's milliseconds). */
export function behaviourFromConfig(config: {
  mcpAllowExperimental: boolean;
  mcpSmsSendPolicy: "known" | "any";
  mcpSmsSendLimitPerHour: number;
  lockRollbackAfterMs: number;
  lockWanCheck: boolean;
  wanReconnectAfterMs: number;
  alertsEnabled: boolean;
  alertNotifyMinSeverity: AlertSeverityFloor;
  alertRsrpThresholdDbm: number;
  alertSinrThresholdDb: number;
  smsAutoMarkRead: boolean;
  smsTrashRetentionDays: number;
  defaultCountryCode: string;
}): BehaviourValues {
  return {
    agentExperimental: config.mcpAllowExperimental,
    agentSmsSendPolicy: config.mcpSmsSendPolicy,
    agentSmsSendLimitPerHour: config.mcpSmsSendLimitPerHour,
    lockRollbackAfterMin: Math.round(config.lockRollbackAfterMs / 60_000),
    lockWanCheck: config.lockWanCheck,
    wanReconnectAfterMin: Math.round(config.wanReconnectAfterMs / 60_000),
    alertsEnabled: config.alertsEnabled,
    alertNotifyMinSeverity: config.alertNotifyMinSeverity,
    alertRsrpThresholdDbm: config.alertRsrpThresholdDbm,
    alertSinrThresholdDb: config.alertSinrThresholdDb,
    smsAutoMarkRead: config.smsAutoMarkRead,
    smsTrashDays: config.smsTrashRetentionDays,
    defaultCountryCode: config.defaultCountryCode,
  };
}

/** The values in force: the console's where it set one, `.env`'s elsewhere. */
export function resolveBehaviour(env: BehaviourValues, overrides: BehaviourOverrides): BehaviourValues {
  const resolved = { ...env } as Record<BehaviourKey, unknown>;
  for (const key of KEYS) {
    const value = overrides[key];
    if (value !== undefined && value !== null) resolved[key] = value;
  }
  return resolved as unknown as BehaviourValues;
}

export interface BehaviourEntry<V> {
  value: V;
  source: "console" | "env";
  envValue: V;
}

export type BehaviourReport = { [K in BehaviourKey]: BehaviourEntry<BehaviourValues[K]> };

/** Each value in force, who set it and what `.env` says (for the console's settings page). */
export function describeBehaviour(env: BehaviourValues, overrides: BehaviourOverrides): BehaviourReport {
  const report = {} as Record<BehaviourKey, BehaviourEntry<unknown>>;
  for (const key of KEYS) {
    const value = overrides[key];
    const set = value !== undefined && value !== null;
    report[key] = { value: set ? value : env[key], source: set ? "console" : "env", envValue: env[key] };
  }
  return report as unknown as BehaviourReport;
}

function readBoolean(key: string, raw: unknown): boolean {
  if (typeof raw !== "boolean") throw new CpeControlValidationError(`"${key}" must be true, false or null (follow .env)`);
  return raw;
}

function readChoice<T extends string>(key: string, raw: unknown, allowed: ReadonlyArray<T>): T {
  if (typeof raw !== "string" || !(allowed as ReadonlyArray<string>).includes(raw)) {
    throw new CpeControlValidationError(`"${key}" must be one of ${allowed.map((v) => `"${v}"`).join(", ")} or null (follow .env)`);
  }
  return raw as T;
}

function readInteger(key: string, raw: unknown, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new CpeControlValidationError(`"${key}" must be a whole number from ${min} to ${max}, or null (follow .env)`);
  }
  return raw;
}

/** `0` turns it off; otherwise the window in minutes. */
function readMinutesOrOff(key: string, raw: unknown, range: { min: number; max: number }): number {
  if (raw === 0) return 0;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < range.min || raw > range.max) {
    throw new CpeControlValidationError(`"${key}" must be 0 (off) or a whole number of minutes from ${range.min} to ${range.max}, or null (follow .env)`);
  }
  return raw;
}

function readCountryCode(raw: unknown): string {
  if (raw === "") return "";
  if (typeof raw !== "string" || !/^\+?\d{1,4}$/.test(raw.trim())) {
    throw new CpeControlValidationError('"defaultCountryCode" must be a country calling code such as "+353", "" (from the SIM) or null (follow .env)');
  }
  return `+${raw.trim().replace(/^\+/, "")}`;
}

function readValue(key: BehaviourKey, raw: unknown): BehaviourValues[BehaviourKey] {
  switch (key) {
    case "agentExperimental":
    case "lockWanCheck":
    case "alertsEnabled":
    case "smsAutoMarkRead":
      return readBoolean(key, raw);
    case "agentSmsSendPolicy":
      return readChoice(key, raw, ["known", "any"] as const);
    case "agentSmsSendLimitPerHour":
      return readInteger(key, raw, 0, SMS_SEND_LIMIT_MAX);
    case "lockRollbackAfterMin":
      return readMinutesOrOff(key, raw, LOCK_ROLLBACK_MIN);
    case "wanReconnectAfterMin":
      return readMinutesOrOff(key, raw, WAN_RECONNECT_MIN);
    case "alertNotifyMinSeverity":
      return readChoice(key, raw, ["info", "warning", "critical"] as const);
    case "alertRsrpThresholdDbm":
      return readInteger(key, raw, RSRP_THRESHOLD.min, RSRP_THRESHOLD.max);
    case "alertSinrThresholdDb":
      return readInteger(key, raw, SINR_THRESHOLD.min, SINR_THRESHOLD.max);
    case "smsTrashDays":
      return readInteger(key, raw, SMS_TRASH_DAYS.min, SMS_TRASH_DAYS.max);
    case "defaultCountryCode":
      return readCountryCode(raw);
  }
}

/** A change from the console: each named setting gets a valid value, or `null` to follow `.env` again. */
export function readBehaviourPatch(body: Readonly<Record<string, unknown>>): BehaviourOverrides {
  const patch: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(body)) {
    if (key === "redactApi") throw new CpeControlValidationError("Masking is set for each token now: POST /api/console/tokens/masking");
    if (key === "agentWrites" || key === "agentAccessControl" || key === "agentSms") throw new CpeControlValidationError("What a token may do through MCP is its own permissions now: POST /api/console/tokens/permissions");
    if (!(KEYS as ReadonlyArray<string>).includes(key)) throw new CpeControlValidationError(`Unknown setting "${key}"`);
    patch[key] = raw === null ? null : readValue(key as BehaviourKey, raw);
  }
  if (Object.keys(patch).length === 0) throw new CpeControlValidationError("Nothing to change");
  return patch as BehaviourOverrides;
}

/** The stored overrides this version understands; anything else is dropped, never half-honoured. */
export function sanitizeBehaviourOverrides(stored: unknown): StoredBehaviour {
  if (typeof stored !== "object" || stored === null) return {};
  const kept: Record<string, unknown> = {};
  for (const key of KEYS) {
    const raw = (stored as Record<string, unknown>)[key];
    if (raw === undefined || raw === null) continue;
    try {
      kept[key] = readValue(key, raw);
    } catch {
      // A value this version cannot honour follows .env instead
    }
  }
  const { redactApi, agentWrites, agentAccessControl, agentSms } = stored as Record<string, unknown>;
  return {
    ...(kept as BehaviourOverrides),
    ...(typeof redactApi === "boolean" ? { redactApi } : {}),
    ...(typeof agentWrites === "boolean" ? { agentWrites } : {}),
    ...(typeof agentAccessControl === "boolean" ? { agentAccessControl } : {}),
    ...(agentSms === "none" || agentSms === "read" || agentSms === "full" ? { agentSms } : {}),
  };
}
