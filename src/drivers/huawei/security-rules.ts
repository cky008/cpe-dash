import { readTableXml, singleField } from "../../protocols/hilink/table-xml.ts";
import { isPrivateOrLanIpv4 } from "../../lan-address.ts";
import { isHostIp, isIpv4 } from "../../input/fields.ts";
import { onLan } from "../../lan-settings.ts";
import { DHCP_POOL, SIP_ALG, parseSip, parseDhcpPool } from "../../protocols/hilink/lan-settings.ts";
import { VIRTUAL_SERVERS, buildForwards, parseForwards } from "../../protocols/hilink/port-forwarding.ts";
import { createHmac, randomBytes } from "node:crypto";
import { type AccessRequestContext, accessGuardFromHosts, canonicalAddress, uniqueAddressOwner } from "../../access-control.ts";
import { completeAccessGuard, normalizeMac } from "../../access-plan.ts";
import { type WriteCheck, settleCheck } from "../../device-access.ts";
import type { LanResult } from "../../lan-settings.ts";
import { type SipSettings, type SipChange, type ForwardChange, type PortForwards, planForwards, sameRules, type DomainRules, type IpRules, type IpChange, type SecurityChange, checkDomainAccess, checkIpAccess, invalidRule, planDomainRules, planIpRules } from "../../network-rules.ts";
import type { EphemeralCpeSession } from "../../protocols/hilink/client.ts";
import { DOMAIN_FILTERS, IP_FILTERS, SECURITY_CONFIG, SECURITY_FEATURES, buildDomainRules, buildIpRules, parseDomainRules, parseIpRules, securityOptions } from "../../protocols/hilink/network-rules.ts";
import { parseHostInfoJson } from "../../protocols/hilink/parsers.ts";
import { getXmlTag } from "../../protocols/hilink/xml.ts";
import { CpeApiError } from "../../session-errors.ts";

/** An opaque version can be returned with masked lists, without exporting a guessable hash of their contents. */
let versionKey: Buffer | undefined;
export function versionedLan<T extends object>(session: EphemeralCpeSession, scope: string, table: T): T & { revision: string } {
  versionKey ??= randomBytes(32);
  // Row order matters. Object field order can vary between callers and the router's parser.
  const text = JSON.stringify([session.baseUrl, scope, table], (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const row = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]]));
  });
  return { ...table, revision: createHmac("sha256", versionKey).update(text).digest("hex") };
}

async function options(session: EphemeralCpeSession) {
  const flags = await session.get(SECURITY_FEATURES);
  let config = "";
  try { config = await session.get(SECURITY_CONFIG); } catch (error) {
    if (!(error instanceof CpeApiError)) throw error;
  }
  return securityOptions(flags, config);
}

async function filterState(session: EphemeralCpeSession, tag: string) {
  const xml = readTableXml(await session.get("/api/security/firewall-switch"));
  const flag = (field: string) => {
    const value = singleField(xml, field);
    return value === "1" ? true : value === "0" ? false : null;
  };
  const main = flag("FirewallMainSwitch");
  const filter = flag(tag);
  const active = main === false || filter === false ? false : main && filter;
  return { active, switches: { main, filter } };
}

async function ruleHosts(session: EphemeralCpeSession, ctx: AccessRequestContext, ipv6: boolean) {
  const hosts = parseHostInfoJson(await session.get("/api/system/HostInfo"), { sanitize: false });
  const guard = accessGuardFromHosts(hosts, ctx.requesterIp);
  if (!completeAccessGuard(guard)) invalidRule("The host list cannot protect the requester and the machine running FengSui");
  const protectedRows = guard.protectedDevices.flatMap(({ macAddress }) => hosts.filter(h => normalizeMac(h.macAddress) === macAddress).map(h => ({
    macAddress, ipv4Address: h.ipv4Address, ipv6Addresses: h.ipv6Addresses,
  })));
  // A directly known caller need not have a lease or even appear in HostInfo. Never
  // assume a MAC-scoped allow rule covers an address without a known device.
  const peer = canonicalAddress(ctx.requesterIp ?? "");
  if (peer && !protectedRows.some(h => h.ipv4Address === peer || h.ipv6Addresses.some(ip => canonicalAddress(ip) === peer))) {
    if (isHostIp(peer)) protectedRows.push({ macAddress: "", ipv4Address: peer, ipv6Addresses: [] });
    else if (ipv6 && /^[23][a-f0-9]{3}:/.test(peer)) protectedRows.push({ macAddress: "", ipv4Address: "", ipv6Addresses: [peer] });
  }
  return { protectedRows, hosts };
}

function checkBoundAddresses(before: IpRules, change: IpChange, hosts: ReturnType<typeof parseHostInfoJson>, activating = false): void {
  for (const rule of change.rules) {
    if (!rule.enabled || !rule.macAddress) continue;
    if (!activating && change.mode === before.mode && before[change.mode]?.some(old => sameRules([old], [rule]))) continue;
    const owner = uniqueAddressOwner(hosts, rule.lan);
    if (!owner || normalizeMac(owner.macAddress) !== rule.macAddress) {
      invalidRule("Check the selected device's current address and any conflicting devices");
    }
  }
}

export function privateWan(value: string): boolean | null {
  return isIpv4(value) && value !== "0.0.0.0" ? isPrivateOrLanIpv4(value) : null;
}

export async function readPortForwards(session: EphemeralCpeSession, scope = "", knownWan?: string): Promise<PortForwards> {
  const limits = await options(session);
  const table = parseForwards(await session.get(VIRTUAL_SERVERS));
  if (!table) invalidRule("Could not read the entire forwarding table");
  let wan = knownWan ?? "";
  if (knownWan === undefined) {
    try { wan = getXmlTag(await session.get("/api/device/information"), "WanIPAddress") ?? ""; }
    catch (error) { if (!(error instanceof CpeApiError)) throw error; }
  }
  return versionedLan(session, scope, { section: "portForward", limit: limits.portForward.limit, ...table, privateWan: privateWan(wan) });
}

async function applyForwards(session: EphemeralCpeSession, check: WriteCheck, change: ForwardChange, scope: string, knownWan?: string): Promise<LanResult> {
  const before = await readPortForwards(session, scope, knownWan);
  const operation = planForwards(before, change);
  if (operation === "unchanged") return { settings: before, changed: false, verified: true };
  if (operation === "check") {
    // A stale destination must still be removable or switchable off. Only an exact disable
    // skips revalidation. Creating an initially disabled rule still binds its destination.
    const edits = change.rules.filter(next => !before.rules.some(row =>
      sameRules([row], [next]) || (!next.enabled && row.enabled && sameRules([row], [{ ...next, enabled: true }]))));
    if (edits.length) {
      const pool = parseDhcpPool(await session.get(DHCP_POOL));
      if (!pool || edits.some(row => !onLan(row.lan, pool.gateway, pool.netmask))) invalidRule("Check the destination on this router's LAN");
    }
    if (edits.some(r => r.macAddress)) {
      const hosts = parseHostInfoJson(await session.get("/api/system/HostInfo"), { sanitize: false });
      for (const { macAddress, lan } of edits) {
        if (!macAddress) continue;
        const owner = uniqueAddressOwner(hosts, lan);
        if (!owner || normalizeMac(owner.macAddress) !== macAddress) {
          invalidRule("Check the selected device's current address and any conflicting devices");
        }
      }
    }
  }
  check.endpoints.push(VIRTUAL_SERVERS);
  await session.postXml(VIRTUAL_SERVERS, buildForwards(change.rules, operation === "check"));
  let after: PortForwards | null = null;
  try { after = await readPortForwards(session, scope); } catch { /* accepted but not confirmed */ }
  const verified = after === null ? null : sameRules(after.rules, change.rules);
  settleCheck(check, verified);
  return { settings: after, changed: verified === true, verified: verified === true };
}

/** The page checks CLAT, bridge and Ethernet. Accept only the observed compatible IP mode
 * or an explicit indication that the respective module is absent. Never change uplinks here. */
async function sipConflict(session: EphemeralCpeSession): Promise<SipSettings["conflict"]> {
  const read = async (path: string) => {
    try { return await session.get(path); }
    catch (error) {
      if (!(error instanceof CpeApiError)) throw error;
      return "";
    }
  };
  const modules = readTableXml(await read("/api/global/module-switch"));
  const ip = singleField(modules, "lan_ipmodeswitch_enabled");
  const bridge = singleField(modules, "bridge_enabled");
  const cradle = singleField(modules, "cradle_enabled");
  if ([ip, bridge, cradle].some(flag => flag !== undefined && flag !== "0" && flag !== "1")) return "unknown";
  if (ip !== "0") {
    const xml = readTableXml(await read("/api/lan/switch-ipmode"));
    const mode = singleField(xml, "ipmode");
    if (singleField(xml, "switchmode") !== "2") return "unknown";
    if (mode === "1") return "ipMode";
    if (mode !== "3") return "unknown";
  }
  if (bridge !== "0") {
    const mode = singleField(readTableXml(await read("/api/security/bridgemode")), "bridgemode");
    if (mode === "1") return "bridge";
    if (mode !== "0") return "unknown";
  }
  if (cradle !== "0") {
    const status = singleField(readTableXml(await read("/api/cradle/status-info")), "connectstatus");
    if (status === "901") return "ethernet";
    if (status !== "902") return "unknown";
  }
  return null;
}

export async function readSip(session: EphemeralCpeSession, scope = ""): Promise<SipSettings> {
  const settings = parseSip(await session.get(SIP_ALG));
  if (!settings) invalidRule("Cannot read the complete SIP ALG settings");
  return versionedLan(session, scope, { section: "sipAlg", ...settings, conflict: await sipConflict(session) });
}

async function applySip(session: EphemeralCpeSession, check: WriteCheck, change: SipChange, scope: string): Promise<LanResult> {
  const before = await readSip(session, scope);
  if (before.conflict) invalidRule("SIP ALG is unavailable for this uplink");
  if (change.revision !== before.revision) invalidRule("The SIP ALG settings changed. Refresh first.");
  if (!change.enabled && change.port !== before.port) invalidRule("Keep the current port when disabling SIP ALG");
  if (before.enabled === change.enabled && before.port === change.port) return { settings: before, changed: false, verified: true };
  check.endpoints.push(SIP_ALG);
  await session.postXml(SIP_ALG, { SipStatus: change.enabled ? "1" : "0", SipPort: String(change.port) });
  let after: SipSettings | null = null;
  try { after = await readSip(session, scope); } catch { /* do not retry an accepted change */ }
  const verified = after === null ? null : after.enabled === change.enabled && after.port === change.port;
  settleCheck(check, verified);
  return { settings: after, changed: verified === true, verified: verified === true };
}

type FilterLists = IpRules | DomainRules;

/**
 * The two lists of a filter, then its switches. The H168-383 answers `100002` for its domain lists while
 * their switch is off: refused by a filter that is not in force, they are hidden, not broken. Any other
 * refusal stays the router error it is. Either way each endpoint is read at most once.
 */
async function filterLists<T>(session: EphemeralCpeSession, tag: string, readLists: () => Promise<T>) {
  let lists: T | null = null;
  let refused: CpeApiError | null = null;
  try { lists = await readLists(); } catch (error) {
    if (!(error instanceof CpeApiError) || error.code !== "100002") throw error;
    refused = error;
  }
  const state = await filterState(session, tag);
  if (refused && state.active !== false) throw refused;
  return { lists, state };
}

const HIDDEN = { mode: "deny", allow: null, hidden: true } as const;

export async function readSecurityRules(session: EphemeralCpeSession, section: FilterLists["section"], scope = ""): Promise<FilterLists> {
  const flags = await options(session);
  if (section === "domainFilter") {
    const { allow: dual, ...limits } = flags[section];
    const { lists, state } = await filterLists(session, "firewallurlfilterswitch", async () => {
      const deny = parseDomainRules(await session.get(DOMAIN_FILTERS.deny), "deny", limits.perDevice.deny);
      const allow = dual ? parseDomainRules(await session.get(DOMAIN_FILTERS.allow), "allow", limits.perDevice.allow) : null;
      if (!deny || (dual && !allow)) invalidRule("Cannot read the complete domain lists");
      return { mode: allow?.mode ?? "deny", deny: deny.rules, allow: allow?.rules ?? null };
    });
    return versionedLan(session, scope, { section, ...limits, ...(lists ?? { ...HIDDEN, deny: [] }), ...state });
  }
  const { allow: dual, ...limits } = flags[section];
  const { lists, state } = await filterLists(session, "FirewallIPFilterSwitch", async () => {
    const deny = parseIpRules(await session.get(IP_FILTERS.deny), "deny");
    const allow = dual ? parseIpRules(await session.get(IP_FILTERS.allow), "allow") : null;
    if (!deny || (dual && !allow)) invalidRule("Cannot read the complete IP filter lists");
    return { mode: allow?.mode ?? "deny", deny: deny.rules, allow: allow?.rules ?? null };
  });
  return versionedLan(session, scope, { section, ...limits, ...(lists ?? { ...HIDDEN, deny: [] }), ...state });
}

/**
 * Check the saved rules before enabling a switch, even when the list itself did not change. A list the
 * router hides until its filter is on cannot be checked, and is let through: refusing would leave no way
 * to turn the filter on, and the router's own page turns it on unseen too. These filters are for traffic
 * to the internet, so FengSui should still be there to turn it off again; on a real H168-383 the LAN was
 * seen to go on working only under the MAC list, not checked for the IP and domain lists.
 */
export async function checkSecurityActivation(session: EphemeralCpeSession, section: FilterLists["section"], ctx: AccessRequestContext): Promise<void> {
  const before = await readSecurityRules(session, section);
  if (before.hidden) return;
  const { protectedRows, hosts } = await ruleHosts(session, ctx, before.section === "ipFilter" && before.ipv6);
  if (before.section === "domainFilter") checkDomainAccess(before, before.mode, before[before.mode]!, protectedRows);
  else {
    const change = { section: before.section, mode: before.mode, rules: before[before.mode]!, revision: before.revision };
    checkIpAccess(before, change, protectedRows);
    checkBoundAddresses(before, change, hosts, true);
  }
}

export async function applySecurityRules(session: EphemeralCpeSession, check: WriteCheck, change: SecurityChange, ctx: AccessRequestContext, scope = "", knownWan?: string): Promise<LanResult> {
  if (change.section === "sipAlg") return applySip(session, check, change, scope);
  if (change.section === "portForward") return applyForwards(session, check, change, scope, knownWan);
  const { section, mode, rules } = change;
  const before = await readSecurityRules(session, section, scope);
  if (before.hidden) invalidRule("The router does not show this list while the firewall or this filter is off. Turn them on and read the list again before editing.");
  if (before.switches?.main == null || before.switches.filter === null) invalidRule("Check the firewall switches before editing");
  const { protectedRows, hosts } = await ruleHosts(session, ctx, before.section === "ipFilter" && before.ipv6);
  let request: Record<string, unknown>;
  let path: string;
  if (change.section === "ipFilter" && before.section === "ipFilter") {
    if (!planIpRules(before, change, protectedRows)) return { settings: before, changed: false, verified: true };
    checkBoundAddresses(before, change, hosts);
    path = IP_FILTERS[mode];
    request = buildIpRules(mode, change.rules);
  } else if (change.section === "domainFilter" && before.section === "domainFilter") {
    if (!planDomainRules(before, change, protectedRows)) return { settings: before, changed: false, verified: true };
    path = DOMAIN_FILTERS[mode];
    request = buildDomainRules(change.rules, before.perDevice[mode]);
  } else invalidRule("Unexpected security panel");
  check.endpoints.push(path);
  await session.postXml(path, request);
  // The chosen endpoint changes currentmode. Check both tables and the switches, without posting again.
  let after: FilterLists | null = null;
  try { after = await readSecurityRules(session, section, scope); } catch { /* accepted but not confirmed */ }
  const { revision: _old, ...table } = before;
  // Turned off meanwhile and hidden: nothing was read to compare with
  const verified = after === null || after.hidden ? null : after.revision === versionedLan(session, scope, { ...table, mode, [mode]: rules }).revision;
  settleCheck(check, verified);
  return { settings: after, changed: verified === true, verified: verified === true };
}
