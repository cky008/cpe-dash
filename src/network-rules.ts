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
  /** Both bits affect the revision, including when neither switch currently enforces the list. */
  switches?: { main: boolean | null; filter: boolean | null };
  deny: T[];
  allow: T[] | null;
  /**
   * The router does not show its lists while the firewall or this filter is off. `mode`, `deny` and
   * `allow` then say nothing about what it has stored (`deny` is empty and `allow` null), and nothing
   * can be saved until the filter is on.
   */
  hidden?: true;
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
export type SecurityChange = IpChange | DomainChange | ForwardChange | SipChange;
export const SECURITY_ACTIONS = { ipFilter: "set_ip_filter", domainFilter: "set_domain_filter", portForward: "set_port_forwarding", sipAlg: "set_sip_alg" } as const;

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

/** Every port, as the router stores it. An IP rule keeps it blank: "any port" has one spelling to compare. */
export const ALL_PORTS = "1-65535";

function readIpPorts(value: string): string {
  const ports = readPorts(value);
  return ports === ALL_PORTS ? "" : ports;
}

/** URL provides one spelling for equivalent literals, including in the offline demo. */
/** Addresses eligible for the device selector in IP and forwarding rules. */
export function ruleAddresses(ipv4: string, ipv6: readonly string[]): string[] {
  const addresses = isHostIp(ipv4) ? [ipv4] : [];
  for (const raw of ipv6) {
    const ip = globalV6(raw);
    if (ip) addresses.push(ip);
  }
  return addresses;
}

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
  const lanPorts = readIpPorts(value("lanPorts"));
  const wanPorts = readIpPorts(value("wanPorts"));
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

/** Rule fields are scalars or ordered lists of scalars. Property order is not a change. */
export function sameRules<T extends object>(left: T[], right: T[]): boolean {
  return left.length === right.length && left.every((row, i) => {
    const other = right[i]!;
    const keys = [...new Set([...Object.keys(row), ...Object.keys(other)])];
    return JSON.stringify(row, keys) === JSON.stringify(other, keys);
  });
}

export function validateTable<T extends object>(before: FilterTables<T>, change: { revision: string; mode: ListMode; rules: T[] }): boolean {
  if (before.revision !== change.revision) invalidRule("This list changed. Refresh it before editing.");
  const rows = before[change.mode];
  if (!rows || change.rules.length > before.limit) invalidRule("Unsupported mode or too many rules");
  return before.mode !== change.mode || !sameRules(rows, change.rules);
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
  for (const h of protectedHosts) {
    const ips = [h.ipv4Address].filter(ip => isIpv4(ip) && ip !== "0.0.0.0");
    for (const addr of h.ipv6Addresses) {
      const ip = globalV6(addr);
      if (before.ipv6 && ip) ips.push(ip);
    }
    const unsafe = mode === "deny"
      ? rules.some(r => r.enabled && ((!!h.macAddress && r.macAddress === h.macAddress) || ips.some(ip => covers(r, ip))))
      : ips.some(ip => !rules.some(r => r.enabled && (!r.macAddress || r.macAddress === h.macAddress) && covers(r, ip) &&
          r.protocol === "both" && !r.wan && !r.wanPorts && !r.lanPorts));
    if (!ips.length || unsafe) invalidRule("Keep full access for every protected device");
  }
}

export interface DomainRule {
  domain: string;
  enabled: boolean;
  /** Empty means all devices. */
  macAddresses: string[];
}

export interface DomainRules extends FilterTables<DomainRule> {
  section: "domainFilter";
  perDevice: Record<ListMode, boolean>;
  perRule: number;
  total: number;
  fuzzyAllow: boolean;
}

export interface DomainChange {
  section: "domainFilter";
  revision: string;
  mode: ListMode;
  rules: DomainRule[];
}

export function readDomainRule(row: Fields): DomainRule {
  checkRuleKeys(row, ["domain", "enabled", "macAddresses"]);
  const raw = requiredString(row, "domain", 253);
  const domain = raw.toLowerCase();
  const labels = domain.split(".");
  if (!/^[\da-zA-Z.-]+$/.test(raw) || labels.length < 2 || /^\d+$/.test(labels.at(-1)!) ||
      labels.some(label => !label || label.length > 63 || label.startsWith("-") || label.endsWith("-"))) {
    invalidRule("Enter a domain such as media.example.org without a scheme, port or path");
  }
  const targets = row["macAddresses"] === undefined ? [] : row["macAddresses"];
  if (!Array.isArray(targets) || targets.length > 16) invalidRule("Choose up to 16 devices for a domain");
  const macAddresses = targets.map((v: unknown) =>
    (typeof v === "string" && v.length <= 17 && normalizeMac(v)) || invalidRule("Invalid device in a domain rule")).sort();
  if (new Set(macAddresses).size !== macAddresses.length) invalidRule("Duplicate device in domain rule");
  return { domain, enabled: ruleStatus(row), macAddresses };
}

export function readDomainChange(args: Fields): DomainChange {
  const mode = oneOf(args, "mode", LIST_MODES);
  const rules = readRules(args["rules"], readDomainRule, r => r.domain);
  if (mode === "allow" && !rules.some(r => r.enabled)) invalidRule("Keep at least one enabled domain on an allow list");
  return { section: "domainFilter", mode, rules, revision: readRevision(args) };
}

export function checkDomainAccess(before: DomainRules, mode: ListMode, rules: DomainRule[], protectedHosts: readonly RuleHost[]): void {
  if (!protectedHosts.length || (mode === "allow" && !rules.some(r => r.enabled))) invalidRule("Check the domain list before turning it on");
  let total = 0;
  for (const { macAddresses, enabled } of rules) {
    total += macAddresses.length;
    if (macAddresses.length > (before.perDevice[mode] ? before.perRule : 0) || total > before.total) invalidRule("Check how many devices this list supports");
    if (enabled && protectedHosts.some(h => macAddresses.includes(h.macAddress))) invalidRule("Do not target protected devices in domain rules");
  }
}

export function planDomainRules(before: DomainRules, change: DomainChange, protectedHosts: readonly RuleHost[]): boolean {
  if (!validateTable(before, change)) return false;
  checkDomainAccess(before, change.mode, change.rules, protectedHosts);
  return true;
}

export interface Forward {
  name: string;
  enabled: boolean;
  protocol: "tcp" | "udp" | "both";
  wanPorts: string;
  lanPorts: string;
  lan: string;
  remote: string;
  macAddress: string;
}

export interface ForwardChange {
  section: "portForward";
  revision: string;
  rules: Forward[];
}

export interface PortForwards extends ForwardChange {
  limit: number;
  /** Absent or unknown is different from a router that explicitly reserves no ports. */
  excluded: string[] | null;
  privateWan: boolean | null;
}

function bounds(ports: string): [number, number] {
  const [start, end = start] = ports.split("-");
  return [Number(start), Number(end)];
}

function overlap(left: string, right: string): boolean {
  const [a, b] = bounds(left);
  const [c, d] = bounds(right);
  return a <= d && c <= b;
}

export function readForward(row: Fields): Forward {
  checkRuleKeys(row, ["name", "enabled", "protocol", "lan", "remote", "wanPorts", "lanPorts", "macAddress"]);
  const name = requiredString(row, "name", 128);
  if (/[\u0000-\u001f\u007f]/u.test(name)) invalidRule("Invalid forwarding rule name");
  const protocol = oneOf(row, "protocol", ["both", "tcp", "udp"] as const);
  const lan = requiredString(row, "lan", 15);
  const remote = optionalString(row, "remote", 15) ?? "";
  const mac = optionalString(row, "macAddress", 17);
  const macAddress = mac ? normalizeMac(mac) : "";
  if (macAddress === null || !isHostIp(lan) || (remote && !isHostIp(remote))) invalidRule("Check the forwarding addresses");
  const wanPorts = readPorts(requiredString(row, "wanPorts", 11));
  const lanPorts = readPorts(requiredString(row, "lanPorts", 11));
  const [a, b] = bounds(wanPorts);
  const [c, d] = bounds(lanPorts);
  if (b - a !== d - c) invalidRule("Forward the same number of ports on each side");
  return { name, enabled: ruleStatus(row), protocol, lan, remote, wanPorts, lanPorts, macAddress };
}

export function readForwards(value: unknown): Forward[] {
  const rules = readRules(value, readForward, r => r.name.toLowerCase());
  rules.forEach((rule, i) => {
    if (rules.slice(0, i).some(other => (rule.protocol === "both" || other.protocol === "both" || rule.protocol === other.protocol) &&
        overlap(rule.wanPorts, other.wanPorts))) invalidRule("WAN ports overlap for this protocol");
  });
  return rules;
}

export function readForwardChange(args: Fields): ForwardChange {
  return { section: "portForward", rules: readForwards(args["rules"]), revision: readRevision(args) };
}

export function planForwards(before: PortForwards, change: ForwardChange): "check" | "remove" | "unchanged" {
  if (before.revision !== change.revision) invalidRule("The forwarding table changed. Refresh first.");
  if (sameRules(before.rules, change.rules)) return "unchanged";
  const added = change.rules.filter(next => !before.rules.some(row => sameRules([row], [next])));
  if (!added.length && before.rules.length > change.rules.length) return "remove";
  if (change.rules.length > before.limit || !before.excluded) invalidRule("Check the router's forwarding limits and reserved ports");
  for (const row of added) {
    if (before.excluded.some(ports => overlap(ports, row.wanPorts))) invalidRule("A WAN port is unavailable on this router");
  }
  return "check";
}

export interface SipChange {
  section: "sipAlg";
  enabled: boolean;
  port: number;
  revision: string;
}

export interface SipSettings extends SipChange {
  conflict: "ipMode" | "ethernet" | "bridge" | "unknown" | null;
}

export function readSipChange(args: Fields): SipChange {
  const enabled = args["enabled"];
  const port = args["port"];
  if (typeof enabled !== "boolean" || typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    invalidRule("Check the SIP ALG switch and port");
  }
  return { section: "sipAlg", enabled, port, revision: readRevision(args) };
}
