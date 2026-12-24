import type { AgentSmsAccess, BehaviourValues } from "./behaviour-settings.ts";
import type { SmsAbilities } from "./sms/types.ts";
import type { TokenPermission } from "./console-policy.ts";
import type { WriteAccess, WriteFeatureState, WriteResultRecord } from "./device-access.ts";
import { AGENT_TEST_FEATURES, type AgentTestFeature, type ReadSection, type WriteFeature } from "./features.ts";

/**
 * Testing the router with an AI agent at one click (FengSui settings → Device, on every model with an
 * experimental write to test). Those writes are on already, unless turned off; what an agent still
 * lacks is the owner's leave: starting the test lets agents test this router and gives the agent's
 * token what it needs, as one informed choice (SMS included unless the owner leaves it out), and ending it
 * puts back exactly what it set that is still as it left it. While something it set stays so, the
 * owner is reminded a few hours after the test's last call, then daily, until a reminder is read or
 * every write the test covers has read back as a match. No dependencies: the daemon, the console and
 * the online demo share these rules.
 */

/**
 * The console settings the test sets, and to what: agents may test this router; for SMS, they may
 * send to a number they are given (the known-only rule would refuse a number the router never
 * texted). What else the agent does is up to its token's permissions.
 */
export const AGENT_TEST_SETTINGS = {
  agentExperimental: true,
  agentSmsSendPolicy: "any",
} as const satisfies Partial<BehaviourValues>;
export type AgentTestSetting = keyof typeof AGENT_TEST_SETTINGS;

const BASE_SETTINGS = ["agentExperimental"] as const satisfies ReadonlyArray<AgentTestSetting>;
const SMS_SETTINGS = ["agentSmsSendPolicy"] as const satisfies ReadonlyArray<AgentTestSetting>;
/**
 * The writes the test covers (`agentTest` in the registry: what an agent's tools can write with the
 * test's permissions, the SIM PIN apart) besides SMS, which counts only while the owner keeps it in.
 */
const BASE_FEATURES = AGENT_TEST_FEATURES.filter((feature) => feature !== "smsWrite");
/** What the agent's token needs: changing the router; with SMS also reading and writing SMS. */
const BASE_PERMISSIONS: ReadonlyArray<TokenPermission> = ["control"];
const SMS_PERMISSIONS: ReadonlyArray<TokenPermission> = ["sms-read", "sms-write"];

/** The first reminder: this long after the test's last call by an agent (or its start). */
export const AGENT_TEST_REMIND_AFTER_MS = 3 * 3_600_000;
/** Then once a day, until a reminder is read. */
export const AGENT_TEST_REMIND_EVERY_MS = 24 * 3_600_000;

/** Why the test cannot start on this router (`409 AGENT_TEST_UNAVAILABLE`). */
export const AGENT_TEST_UNAVAILABLE_MESSAGE = "This router has no experimental write for an AI agent to test (none identified yet, or every write the test covers is verified on this model, turned off, not on this router or not implemented for it)";

/**
 * The read tools the test's prompt has an agent call, and the read section each needs (`null`: there
 * on every router; `cellular`: there where a cellular setting is open). Kept here rather than taken
 * from the operation registry, which the console does not load: `test/agent-test.test.ts` checks each
 * name and section against it.
 */
export const AGENT_TEST_READ_TOOLS: ReadonlyArray<{ tool: string; section: ReadSection | "cellular" | null }> = [
  { tool: "get_cpe_telemetry", section: null },
  { tool: "list_neighbor_cells", section: "neighbors" },
  { tool: "list_terminal_topology", section: "topology" },
  { tool: "get_router_settings", section: "settings" },
  { tool: "get_access_control", section: "accessControl" },
  { tool: "get_cellular_settings", section: "cellular" },
  { tool: "get_sms_status", section: "sms" },
];

/** The write tools the prompt names, and the covered writes each makes (checked against the registry the same way). */
export const AGENT_TEST_WRITE_TOOLS: ReadonlyArray<{ tool: string; features: ReadonlyArray<AgentTestFeature> }> = [
  { tool: "lock_band", features: ["bandLock"] },
  { tool: "lock_cell", features: ["cellLock"] },
  { tool: "unlock_rf_locks", features: ["bandLock"] },
  { tool: "set_device_nickname", features: ["deviceNickname"] },
  { tool: "set_dhcp_reservation", features: ["dhcpReservation"] },
  { tool: "set_ip_filter", features: ["ipFilter"] },
  { tool: "set_domain_filter", features: ["domainFilter"] },
  { tool: "set_port_forwarding", features: ["portForward"] },
  { tool: "set_sip_alg", features: ["sipAlg"] },
  { tool: "set_device_firewall_access", features: ["firewallMacFilter"] },
  { tool: "set_firewall_mac_filter", features: ["firewallMacFilter"] },
  { tool: "set_security_switches", features: ["securitySwitches"] },
  { tool: "set_wifi_and_antenna", features: ["wifi", "antenna"] },
  { tool: "reconnect_cellular", features: ["reconnect"] },
  { tool: "set_mobile_data", features: ["mobileData"] },
  { tool: "reboot_cpe", features: ["reboot"] },
  { tool: "scan_nearby_cells", features: ["neighborScan"] },
  { tool: "set_network_mode", features: ["networkMode"] },
  { tool: "scan_operators", features: ["operatorSelect"] },
  { tool: "select_operator", features: ["operatorSelect"] },
  { tool: "set_sim_slot", features: ["simSlot"] },
  { tool: "set_airplane_mode", features: ["airplaneSwitch"] },
  { tool: "set_data_roaming", features: ["roaming"] },
  { tool: "set_apn", features: ["apn"] },
  { tool: "set_data_limit", features: ["dataLimit"] },
  { tool: "reset_traffic_counters", features: ["trafficReset"] },
  { tool: "send_ussd", features: ["ussd"] },
  { tool: "send_sms", features: ["smsWrite"] },
  { tool: "mark_sms_read", features: ["smsWrite"] },
  { tool: "delete_sms", features: ["smsWrite"] },
];

/**
 * The covered writes an agent makes only once the owner said yes: the ones that take the internet down
 * for a while or for good (a redial, a reboot, mobile data, airplane mode, the SIM slot, the network
 * mode, the operator, the access point, the router's own cell scan, the antenna switched to one that
 * is not attached), one that
 * cannot be undone (clearing the traffic counters), and the ones that go out to the network (a USSD
 * code, a test SMS).
 */
export const AGENT_TEST_ASK_FIRST: ReadonlySet<AgentTestFeature> = new Set<AgentTestFeature>([
  "deviceNickname",
  "dhcpReservation",
  "ipFilter",
  "domainFilter",
  "portForward",
  "sipAlg",
  "firewallMacFilter",
  "reconnect",
  "reboot",
  "neighborScan",
  "mobileData",
  "airplaneSwitch",
  "simSlot",
  "networkMode",
  "operatorSelect",
  "apn",
  "antenna",
  "trafficReset",
  "ussd",
  "smsWrite",
]);

/** MCP tools whose calls mean the test is still going on: the report, the probe, the cellular settings and the SMS sync it uses, and the writes it covers. */
export const AGENT_TEST_TOOLS: ReadonlySet<string> = new Set([
  "get_device_report",
  "probe_router_endpoints",
  "set_experimental_write",
  "get_cellular_settings",
  "sync_sms",
  ...AGENT_TEST_WRITE_TOOLS.map((entry) => entry.tool),
]);

/**
 * A console setting the test set, and the console's value before (`null`: it followed `.env`). A test
 * started by 1.12.0 or earlier also set the switches over MCP of those versions (`agentWrites`,
 * `agentAccessControl`, `agentSms`): kept so that ending it puts those back too (src/mcp-switches.ts).
 */
export type AgentTestSettingChange =
  | { key: "agentExperimental" | "agentWrites" | "agentAccessControl"; before: boolean | null }
  | { key: "agentSms"; before: AgentSmsAccess | null }
  | { key: "agentSmsSendPolicy"; before: "known" | "any" | null };

/** The test in progress, as the console keeps it (`settings.json`). */
export interface AgentTestRecord {
  /** The router's model the owner started the test for. */
  model: string;
  startedAtIso: string;
  /** Results that rolled out of the router report during this test. Any failed or undecided attempt keeps its feature from passing. */
  earlier?: Partial<Record<AgentTestFeature, boolean>>;
  /** The owner kept SMS in the test: its writes count towards a pass. */
  sms: boolean;
  settings: AgentTestSettingChange[];
  /** Tokens the test gave permissions, and which. */
  tokens: Array<{ id: string; name: string; added: TokenPermission[] }>;
  /** The test's last call by an agent (`AGENT_TEST_TOOLS`), or its latest start. */
  lastActivityAtIso: string;
  remindedAtIso: string | null;
  /** The alert of the last reminder: reading it in the console reads the reminder. */
  reminderAlertId: string | null;
  /** The owner read a reminder: none follows for this test. */
  acknowledgedAtIso: string | null;
}

/** A token the console can offer to give what the test needs. */
export interface AgentTestTokenChoice {
  id: string;
  name: string;
  /** What it lacks of what the test needs (`control`; with SMS also `sms-read` and `sms-write`). */
  missing: TokenPermission[];
  /** Its last call to FengSui's MCP endpoint since the daemon started (`null`: none seen). */
  agentUsedAtIso: string | null;
}

/** What starting the test would set now. */
export interface AgentTestPlan {
  /** The daemon binds confirmation to the settings and token grants it offered. */
  revision?: string;
  /** The model is known, and an experimental write the test covers is open on it. */
  available: boolean;
  /** Console settings the test needs that are not set its way. */
  settings: AgentTestSetting[];
  sms: {
    /** SMS can be part of the test: FengSui and the router have SMS, and its experimental write is open. */
    available: boolean;
    /** Console settings SMS testing needs that are not set its way. */
    settings: AgentTestSetting[];
    /** The agents' hourly SMS budget (the confirmation names it). */
    sendLimitPerHour: number;
    /**
     * What the test does after its own message and the reply, on this router (the confirmation says
     * it): where marking read lands, and how the two test messages are deleted, if at all.
     */
    markRead: SmsAbilities["markRead"];
    delete: SmsAbilities["delete"];
  };
  /** Tokens lacking something the test needs, the one an agent used last first. */
  tokens: AgentTestTokenChoice[];
  /** The agent's token as far as FengSui can tell: the last one used on MCP, else the only one to choose from. */
  suggestedTokenId: string | null;
  /** The agent's token needs more than it has, and FengSui cannot see that it has it. */
  tokenNeeded: boolean;
}

/** The test in progress, as the console shows it. */
export interface AgentTestView {
  model: string;
  startedAtIso: string;
  sms: boolean;
  /** What the test set that is still as it left it: ending the test puts these back. */
  settings: AgentTestSetting[];
  tokens: Array<{ id: string; name: string; permissions: TokenPermission[] }>;
  lastActivityAtIso: string;
  remindedAtIso: string | null;
  acknowledged: boolean;
  /** Every write the test covers that is open was tried since the start, and each time read back as a match. */
  passed: boolean;
  /** When the next reminder goes out (`null`: none, because the writes passed, a reminder was read or nothing is left on). */
  remindAtIso: string | null;
}

/** `agentTest` of the console's experimental-writes answer. */
export interface AgentTestStatus {
  /** The test in progress, while something it set is still so. */
  current: AgentTestView | null;
  plan: AgentTestPlan;
}

export function noAgentTestPlan(): AgentTestPlan {
  return { available: false, settings: [], sms: { available: false, settings: [], sendLimitPerHour: 0, markRead: "router", delete: "message" }, tokens: [], suggestedTokenId: null, tokenNeeded: false };
}

/** Never expand the proposed grant when the owner leaves SMS out of the test. */
export function selectedTestPermissions(missing: ReadonlyArray<TokenPermission>, sms: boolean): TokenPermission[] {
  return missing.filter(permission => sms || !SMS_PERMISSIONS.includes(permission));
}

/** The token permissions the test needs, with or without SMS. */
function agentTestPermissions(sms: boolean, access: boolean): TokenPermission[] {
  return [...BASE_PERMISSIONS, ...(access ? ["access" as const] : []), ...(sms ? SMS_PERMISSIONS : [])];
}

/** A token as the plan needs it: what it may do, whether it still works, and its last MCP call (ms). */
export interface AgentTestTokenInfo {
  id: string;
  name: string;
  permissions: ReadonlyArray<TokenPermission>;
  createdAtIso: string;
  expiresAtIso: string | null;
  agentUsedAtMs: number | null;
}

/**
 * What starting the test would set: on a router, of any model, with an experimental write the test
 * covers open on it (one its owner turned off stays off: the test leaves that choice alone), the
 * settings not set its way (those of SMS apart, for the owner to keep or leave out), and the tokens
 * that lack what the test needs, the agent's first.
 */
export function agentTestPlan(input: {
  device: { writes: WriteAccess; features: Readonly<Record<WriteFeature, WriteFeatureState>> };
  values: Pick<BehaviourValues, AgentTestSetting | "agentSmsSendLimitPerHour">;
  /** FengSui reads SMS (SMS_ENABLED) and this router provides it. */
  smsReadable: boolean;
  /** What the router's SMS interface can do besides reading (`null`: nothing listed yet, taken as a router that does it all). */
  smsAbilities?: SmsAbilities | null;
  tokens: ReadonlyArray<AgentTestTokenInfo>;
  nowMs: number;
}): AgentTestPlan {
  const { device, values } = input;
  const covered = BASE_FEATURES.filter((feature) => device.features[feature] === "enabled");
  // The test sends its own message first, so that what it marks read and deletes is only its own: a router that cannot send has no SMS test
  const abilities: SmsAbilities = input.smsAbilities ?? { send: true, delete: "message", markRead: "router" };
  const smsOffered = input.smsReadable && device.features.smsWrite === "enabled" && abilities.send;
  if (device.writes === "unknown" || (covered.length === 0 && !smsOffered)) return noAgentTestPlan();
  const unset = (keys: ReadonlyArray<AgentTestSetting>): AgentTestSetting[] => keys.filter((key) => values[key] !== AGENT_TEST_SETTINGS[key]);
  const access = covered.some(feature => feature === "deviceNickname" || feature === "dhcpReservation" || feature === "ipFilter" || feature === "domainFilter" || feature === "firewallMacFilter");
  const needed = agentTestPermissions(smsOffered, access);
  const live = input.tokens.filter((token) => token.expiresAtIso === null || Date.parse(token.expiresAtIso) > input.nowMs);
  const missing = (token: AgentTestTokenInfo): TokenPermission[] => needed.filter((permission) => !token.permissions.includes(permission));
  let agent: AgentTestTokenInfo | null = null;
  for (const token of live) if (token.agentUsedAtMs !== null && (agent === null || token.agentUsedAtMs > (agent.agentUsedAtMs ?? 0))) agent = token;
  const candidates = live
    .filter((token) => missing(token).length > 0)
    .sort((a, b) => (b.agentUsedAtMs ?? -1) - (a.agentUsedAtMs ?? -1) || b.createdAtIso.localeCompare(a.createdAtIso));
  let suggested: string | null = null;
  if (agent !== null && missing(agent).length > 0) suggested = agent.id;
  else if (agent === null && candidates.length === 1) suggested = candidates[0]?.id ?? null;
  return {
    available: true,
    settings: unset(BASE_SETTINGS),
    sms: {
      available: smsOffered,
      settings: smsOffered ? unset(SMS_SETTINGS) : [],
      sendLimitPerHour: values.agentSmsSendLimitPerHour,
      markRead: abilities.markRead,
      delete: abilities.delete,
    },
    tokens: candidates.map((token) => ({
      id: token.id,
      name: token.name,
      missing: missing(token),
      agentUsedAtIso: token.agentUsedAtMs === null ? null : new Date(token.agentUsedAtMs).toISOString(),
    })),
    suggestedTokenId: suggested,
    tokenNeeded: candidates.length > 0 && !(agent !== null && missing(agent).length === 0),
  };
}

/** What the test set that is still as it left it. */
export interface AgentTestStillOn {
  settings: AgentTestSetting[];
  tokens: Array<{ id: string; name: string; permissions: TokenPermission[] }>;
}

/** Whether this version sets `key` itself (an old switch over MCP it does not). */
export function isAgentTestSetting(key: AgentTestSettingChange["key"]): key is AgentTestSetting {
  return Object.hasOwn(AGENT_TEST_SETTINGS, key);
}

export function agentTestStillOn(
  record: AgentTestRecord,
  now: {
    /** The console's own values (`null` or missing: it follows `.env`). */
    overrides: Readonly<Partial<Record<AgentTestSetting, unknown>>>;
    tokens: ReadonlyArray<{ id: string; permissions: ReadonlyArray<TokenPermission> }>;
  }
): AgentTestStillOn {
  return {
    settings: record.settings.flatMap(({ key }) => (isAgentTestSetting(key) && now.overrides[key] === AGENT_TEST_SETTINGS[key] ? [key] : [])),
    tokens: record.tokens
      .map(({ id, name, added }) => {
        const has = now.tokens.find((token) => token.id === id)?.permissions ?? [];
        return { id, name, permissions: added.filter((permission) => has.includes(permission)) };
      })
      .filter((token) => token.permissions.length > 0),
  };
}

export function anyStillOn(on: AgentTestStillOn): boolean {
  return on.settings.length > 0 || on.tokens.length > 0;
}

/** The covered writes that count for a pass: those open now (not turned off), SMS only when the owner kept it in the test. */
export function agentTestCovered(record: Pick<AgentTestRecord, "sms">, open: (feature: AgentTestFeature) => boolean): AgentTestFeature[] {
  return AGENT_TEST_FEATURES.filter((feature) => open(feature) && (feature !== "smsWrite" || record.sms));
}

/**
 * The report passed: each covered write that is open now was tried since the test started, and every
 * try reached the router and read back as a match (a redial or reboot still being checked has not), or,
 * for a write with nothing to read back (a USSD code, a search for networks), the router took it.
 */
export function agentTestPassed(
  record: Pick<AgentTestRecord, "startedAtIso" | "earlier">,
  covered: ReadonlyArray<AgentTestFeature>,
  writes: ReadonlyArray<Pick<WriteResultRecord, "atIso" | "feature" | "outcome" | "readback">>
): boolean {
  if (covered.length === 0) return false;
  const sinceMs = Date.parse(record.startedAtIso);
  return covered.every((feature) => {
    const tries = writes.filter((write) => write.feature === feature && Date.parse(write.atIso) >= sinceMs);
    const earlier = record.earlier?.[feature];
    return earlier !== false && (earlier === true || tries.length > 0) && tries.every((write) => write.outcome === "applied" && (write.readback === "match" || write.readback === "accepted"));
  });
}

/** When the next reminder is due (`null`: none, because a reminder was read, the writes passed or nothing is left on). */
export function agentTestReminderDueMs(record: AgentTestRecord, stillOn: boolean, passed: boolean): number | null {
  if (record.acknowledgedAtIso !== null || !stillOn || passed) return null;
  return record.remindedAtIso !== null ? Date.parse(record.remindedAtIso) + AGENT_TEST_REMIND_EVERY_MS : Date.parse(record.lastActivityAtIso) + AGENT_TEST_REMIND_AFTER_MS;
}

export function agentTestView(record: AgentTestRecord, on: AgentTestStillOn, passed: boolean): AgentTestView {
  const due = agentTestReminderDueMs(record, anyStillOn(on), passed);
  return {
    model: record.model,
    startedAtIso: record.startedAtIso,
    sms: record.sms,
    settings: [...on.settings],
    tokens: on.tokens.map((token) => ({ ...token, permissions: [...token.permissions] })),
    lastActivityAtIso: record.lastActivityAtIso,
    remindedAtIso: record.remindedAtIso,
    acknowledged: record.acknowledgedAtIso !== null,
    passed,
    remindAtIso: due === null ? null : new Date(due).toISOString(),
  };
}

const PERMISSIONS: ReadonlySet<unknown> = new Set<unknown>([...BASE_PERMISSIONS, "access", ...SMS_PERMISSIONS]);
const BEFORE: Readonly<Record<AgentTestSettingChange["key"], ReadonlySet<unknown>>> = {
  agentExperimental: new Set([true, false, null]),
  agentWrites: new Set([true, false, null]),
  agentAccessControl: new Set([true, false, null]),
  agentSms: new Set(["none", "read", "full", null]),
  agentSmsSendPolicy: new Set(["known", "any", null]),
};
const isText = (value: unknown, max = 256): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const isTime = (value: unknown): value is string => isText(value, 64) && Number.isFinite(Date.parse(value));
const isTimeOrNull = (value: unknown): boolean => value === null || isTime(value);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A stored test this version can read; anything else is dropped, never half-honoured. One a version
 * before 1.9.0 stored also lists the writes it had turned on (`features`): they are on by default
 * now, so that list is read past and not kept.
 */
export function isAgentTestRecord(value: unknown): value is AgentTestRecord {
  if (!isRecord(value)) return false;
  const { settings, tokens } = value;
  return (
    isText(value["model"]) &&
    isTime(value["startedAtIso"]) &&
    (value["earlier"] === undefined || (isRecord(value["earlier"]) && Object.entries(value["earlier"]).every(([key, pass]) => AGENT_TEST_FEATURES.some(feature => feature === key) && typeof pass === "boolean"))) &&
    typeof value["sms"] === "boolean" &&
    Array.isArray(settings) &&
    settings.every((entry: unknown) => isRecord(entry) && Object.hasOwn(BEFORE, String(entry["key"])) && BEFORE[entry["key"] as AgentTestSettingChange["key"]].has(entry["before"])) &&
    Array.isArray(tokens) &&
    tokens.every(
      (entry: unknown) =>
        isRecord(entry) &&
        isText(entry["id"], 64) &&
        isText(entry["name"], 64) &&
        Array.isArray(entry["added"]) &&
        entry["added"].length > 0 &&
        entry["added"].every((permission: unknown) => PERMISSIONS.has(permission))
    ) &&
    isTime(value["lastActivityAtIso"]) &&
    isTimeOrNull(value["remindedAtIso"]) &&
    (value["reminderAlertId"] === null || isText(value["reminderAlertId"], 64)) &&
    isTimeOrNull(value["acknowledgedAtIso"])
  );
}

/** A deep copy with this version's fields only (the store hands out copies). */
export function copyAgentTestRecord(record: AgentTestRecord): AgentTestRecord {
  return {
    model: record.model,
    startedAtIso: record.startedAtIso,
    ...(record.earlier ? { earlier: { ...record.earlier } } : {}),
    sms: record.sms,
    settings: record.settings.map((entry) => ({ ...entry })),
    tokens: record.tokens.map((entry) => ({ ...entry, added: [...entry.added] })),
    lastActivityAtIso: record.lastActivityAtIso,
    remindedAtIso: record.remindedAtIso,
    reminderAlertId: record.reminderAlertId,
    acknowledgedAtIso: record.acknowledgedAtIso,
  };
}
