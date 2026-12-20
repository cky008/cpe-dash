import { normalizeMac } from "./access-state.ts";
import { CpeControlValidationError } from "./control-error.ts";
import { type Fields, ipNumber, isHostIp, isIpv4, oneOf, optionalString, requiredString } from "./input/fields.ts";

/** The two tables are independent. Writing to one of them also selects it. */
export const LIST_MODES = ["deny", "allow"] as const;
export type ListMode = (typeof LIST_MODES)[number];
export const IP_PROTOCOLS = ["both", "tcp", "udp", "icmp"] as const;
export const MAX_RULES = 32;

export interface FilterTables<T> {
  mode: ListMode;
  active: boolean | null;
  deny: T[];
  allow: T[] | null;
  revision: string;
  limit: number;
}
export interface IpRule {
  enabled: boolean;
  protocol: (typeof IP_PROTOCOLS)[number];
  lan: string;
  wan: string;
  lanPorts: string;
  wanPorts: string;
  macAddress: string;
}
export interface IpRules extends FilterTables<IpRule> {
  section: "ipFilter";
  ipv6: boolean;
  ranges: boolean;
  oneSide: boolean;
}
export interface IpChange {
  section: "ipFilter";
  revision: string;
  mode: ListMode;
  rules: IpRule[];
}
export type SecurityChange = IpChange;
export const SECURITY_ACTIONS = { ipFilter: "set_ip_filter" } as const;

export function invalidRule(message: string): never {
  throw new CpeControlValidationError(message);
}

export function readRevision(args: Fields): string {
  const value = requiredString(args, "revision", 64);
  if (!/^[\da-f]{64}$/.test(value)) invalidRule("Read the list again before saving");
  return value;
}

export function ruleFields(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidRule("Expected a rule");
  return value as Fields;
}

export function checkRuleKeys(fields: Fields, expected: string[]): void {
  if (Object.keys(fields).some(key => !expected.includes(key))) invalidRule("Check the rule fields");
}

export function ruleStatus(fields: Fields): boolean {
  const value = fields["enabled"];
  if (typeof value !== "boolean") invalidRule("Choose whether the rule is enabled");
  return value;
}

export function readRules<T>(rows: unknown, read: (fields: Fields) => T, key: (row: T) => string): T[] {
  if (!Array.isArray(rows) || rows.length > MAX_RULES) invalidRule("Invalid rule list or too many rules");
  const result = rows.map(r => read(ruleFields(r)));
  if (new Set(result.map(key)).size !== result.length) invalidRule("Duplicate rule");
  return result;
}

export function readPorts(s: string): string {
  if (!s) return "";
  const parts = s.split("-");
  const [start, end = start] = parts;
  if (parts.length > 2 || parts.some(p => !/^[1-9]\d{0,4}$/.test(p) || +p > 65535) || Number(start) > Number(end)) {
    invalidRule("Choose a port or an ascending port range from 1 to 65535");
  }
  return start === end ? start! : s;
}

/** URL provides one spelling for equivalent literals, including in the offline demo. */
function globalV6(s: string): string | null {
  if (!/^[23][\da-f]{3}:[\da-f:]+$/i.test(s)) return null;
  try { return new URL(`http://[${s}]/`).hostname.slice(1, -1); } catch { return null; }
}

function address(value: string): string {
  if (!value) return "";
  if (value.includes(":")) {
    const [ip, prefix = "128", extra] = value.split("/");
    const host = globalV6(ip!);
    if (!host || extra !== undefined || !/^[1-9]\d{0,2}$/.test(prefix) || +prefix > 128) invalidRule("Check the IPv6 address and prefix");
    return +prefix === 128 ? host : host + "/" + prefix;
  }
  const [start, end, extra] = value.split("-");
  if (!start || extra !== undefined || !isHostIp(start.replace(/(?:\.\*)+$/, match => match.replaceAll("*", "0")))) invalidRule("Check the IPv4 address");
  if (end !== undefined && (start.includes("*") || !isHostIp(end) || ipNumber(start) >= ipNumber(end))) invalidRule("Choose an ascending IPv4 range");
  return value;
}

export function readIpRule(row: Fields): IpRule {
  checkRuleKeys(row, ["enabled", "protocol", "lan", "wan", "lanPorts", "wanPorts", "macAddress"]);
  const value = (key: string) => optionalString(row, key, 48) ?? "";
  const enabled = ruleStatus(row);
  const protocol = oneOf(row, "protocol", IP_PROTOCOLS);
  const lan = address(value("lan"));
  const wan = address(value("wan"));
  const lanPorts = readPorts(value("lanPorts"));
  const wanPorts = readPorts(value("wanPorts"));
  const macAddress = value("macAddress") ? normalizeMac(value("macAddress")) : "";
  if (!lan && !wan) invalidRule("Specify a LAN or WAN address");
  if (lan && wan && lan.includes(":") !== wan.includes(":")) invalidRule("Use the same IP version on both sides");
  if (protocol === "icmp" && (lanPorts || wanPorts)) invalidRule("ICMP does not use ports");
  if (macAddress === null || (macAddress && (!lan || /[*/-]/.test(lan)))) invalidRule("Choose one device or enter an address manually");
  return { enabled, protocol, lan, wan, lanPorts, wanPorts, macAddress };
}

export function readIpChange(args: Fields): IpChange {
  const mode = oneOf(args, "mode", LIST_MODES);
  const rules = readRules(args["rules"], readIpRule, row => JSON.stringify({ ...row, enabled: true }));
  if (mode === "allow" && (!rules.some(r => r.enabled) || rules.some(r => !r.lan))) invalidRule("An allow list needs LAN addresses and at least one enabled rule");
  return { section: "ipFilter", mode, rules, revision: readRevision(args) };
}

export interface RuleHost {
  macAddress: string;
  ipv4Address: string;
  ipv6Addresses: readonly string[];
}

function ipv6Bits(literal: string): string {
  const [first, last] = literal.split("::");
  const head = first ? first.split(":") : [];
  const tail = last ? last.split(":") : [];
  return [...head, ...Array<string>(8 - head.length - tail.length).fill("0"), ...tail]
    .map(group => Number.parseInt(group, 16).toString(2).padStart(16, "0")).join("");
}

function covers(rule: IpRule, ip: string): boolean {
  if ((rule.lan || rule.wan).includes(":") !== ip.includes(":")) return false;
  if (!rule.lan) return true;
  if (ip.includes(":")) {
    const [host, prefix = "128"] = rule.lan.split("/");
    return ipv6Bits(ip).startsWith(ipv6Bits(host!).slice(0, +prefix));
  }
  const [start, end = start] = rule.lan.split("-");
  return ipNumber(start!.replaceAll("*", "0")) <= ipNumber(ip) && ipNumber(ip) <= ipNumber(end!.replaceAll("*", "255"));
}

export function validateTable<T>(before: FilterTables<T>, change: { revision: string; mode: ListMode; rules: T[] }): boolean {
  if (before.revision !== change.revision) invalidRule("This list changed. Refresh it before editing.");
  if (!before[change.mode] || change.rules.length > before.limit) invalidRule("Unsupported mode or too many rules");
  return before.mode !== change.mode || JSON.stringify(before[change.mode]) !== JSON.stringify(change.rules);
}

export function planIpRules(before: IpRules, change: IpChange, protectedHosts: readonly RuleHost[]): boolean {
  if (!validateTable(before, change)) return false;
  checkIpAccess(before, change, protectedHosts);
  return true;
}

export function checkIpAccess(before: IpRules, change: IpChange, protectedHosts: readonly RuleHost[]): void {
  const { mode, rules } = change;
  for (const r of rules) {
    if ((!before.oneSide && (!r.lan || !r.wan)) || (!before.ranges && (r.lan + r.wan).includes("-")) ||
        (!before.ipv6 && (r.lan || r.wan).includes(":"))) invalidRule("This router does not offer that IP filter option");
  }
  if (!protectedHosts.length) invalidRule("Cannot identify the protected host");
  const allPorts = (s: string) => !s || s === "1-65535";
  for (const h of protectedHosts) {
    const ips = [h.ipv4Address].filter(ip => isIpv4(ip) && ip !== "0.0.0.0");
    for (const addr of h.ipv6Addresses) {
      const ip = globalV6(addr);
      if (before.ipv6 && ip) ips.push(ip);
    }
    const unsafe = mode === "deny"
      ? rules.some(r => r.enabled && (r.macAddress === h.macAddress || ips.some(ip => covers(r, ip))))
      : ips.some(ip => !rules.some(r => r.enabled && (!r.macAddress || r.macAddress === h.macAddress) && covers(r, ip) &&
          r.protocol === "both" && !r.wan && allPorts(r.wanPorts) && allPorts(r.lanPorts)));
    if (!ips.length || unsafe) invalidRule("Keep full access for every protected device");
  }
}
