import type { AgentTestRecord } from "./agent-test.ts";
import type { AgentSmsAccess, StoredBehaviour } from "./behaviour-settings.ts";
import type { TokenPermission } from "./console-policy.ts";
import type { AppConfig } from "./types.ts";

/**
 * The three switches FengSui 1.12.0 and earlier had over every token's MCP calls. A token's own
 * permissions alone decide now, so nothing here gates a call: the old values only tell which tokens
 * can do more through MCP than before, and stay in `settings.json` for a return to 1.12.0. No I/O.
 */

/** Which the old switches were: change the router at all, change devices' internet access, SMS. */
export interface McpSwitches {
  writes: boolean;
  access: boolean;
  sms: AgentSmsAccess;
}

/** What the last comparison went by, kept in `settings.json`. */
export interface McpSwitchesSeen {
  /** `.env`'s MCP_ALLOW_MUTATIONS, MCP_ALLOW_ACCESS_CONTROL and MCP_SMS_ACCESS, read once; a later edit changes nothing. */
  env: McpSwitches;
  /** The switches in force then: the console's value, else `env`. */
  used: McpSwitches;
}

export type McpSwitchConfig = Pick<AppConfig, "mcpAllowMutations" | "mcpAllowAccessControl" | "mcpSmsAccess">;

/** The keys the console kept them under, and what the one-click agent test of those versions set them to. */
export const OLD_SWITCH_KEYS = ["agentWrites", "agentAccessControl", "agentSms"] as const;
type OldSwitches = Pick<StoredBehaviour, (typeof OLD_SWITCH_KEYS)[number]>;
const SET_BY_TEST = { agentWrites: true, agentAccessControl: true, agentSms: "full" } as const;

/** `.env`'s values (`null`: this configuration does not carry them); an empty `.env` had both writes off and SMS read. */
export function switchesFromConfig(config: Partial<McpSwitchConfig>): McpSwitches | null {
  if (config.mcpAllowMutations === undefined || config.mcpAllowAccessControl === undefined || config.mcpSmsAccess === undefined) return null;
  return { writes: config.mcpAllowMutations, access: config.mcpAllowAccessControl, sms: config.mcpSmsAccess };
}

/**
 * The stored values as their owner left them. A test an earlier version started had set them for its
 * own time only: one still as the test set it counts as it was before the test.
 */
export function ownersOldSwitches(stored: StoredBehaviour, test: AgentTestRecord | null): OldSwitches {
  const own: Record<string, unknown> = {};
  for (const key of OLD_SWITCH_KEYS) {
    const change = test?.settings.find((entry) => entry.key === key);
    const value = change && stored[key] === SET_BY_TEST[key] ? change.before : stored[key];
    if (value !== undefined && value !== null) own[key] = value;
  }
  return own as OldSwitches;
}

export function switchesInForce(stored: StoredBehaviour, test: AgentTestRecord | null, env: McpSwitches): McpSwitches {
  const own = ownersOldSwitches(stored, test);
  return { writes: own.agentWrites ?? env.writes, access: own.agentAccessControl ?? env.access, sms: own.agentSms ?? env.sms };
}

export function sameSwitches(a: McpSwitches, b: McpSwitches): boolean {
  return a.writes === b.writes && a.access === b.access && a.sms === b.sms;
}

/** Whether the old switches kept a token with `permission` from using it through MCP. */
export function keptFromMcp(permission: TokenPermission, old: McpSwitches): boolean {
  switch (permission) {
    case "sms-read":
      return old.sms === "none";
    case "control":
      return !old.writes;
    case "access":
      return !old.writes || !old.access;
    case "sms-write":
      return !old.writes || old.sms !== "full";
  }
}

function isSwitches(value: unknown): value is McpSwitches {
  if (typeof value !== "object" || value === null) return false;
  const { writes, access, sms } = value as Record<string, unknown>;
  return typeof writes === "boolean" && typeof access === "boolean" && (sms === "none" || sms === "read" || sms === "full");
}

/** The stored comparison, or `null` when there is none this version can read: then every token is compared again. */
export function readSwitchesSeen(value: unknown): McpSwitchesSeen | null {
  if (typeof value !== "object" || value === null) return null;
  const { env, used } = value as Record<string, unknown>;
  return isSwitches(env) && isSwitches(used) ? { env, used } : null;
}
