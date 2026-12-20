import { isPrivateOrLanIpv4 } from "../../lan-address.ts";
import { isIpv4 } from "../../input/fields.ts";
import { onLan } from "../../lan-settings.ts";
import { DHCP_POOL, SIP_ALG, parseSip, parseDhcpPool } from "../../protocols/hilink/lan-settings.ts";
import { VIRTUAL_SERVERS, buildForwards, parseForwards } from "../../protocols/hilink/port-forwarding.ts";
import { createHmac, randomBytes } from "node:crypto";
import { type AccessRequestContext, accessGuardFromHosts } from "../../access-control.ts";
import { normalizeMac } from "../../access-state.ts";
import { type WriteCheck, settleCheck } from "../../device-access.ts";
import type { LanResult } from "../../lan-settings.ts";
import { type SipSettings, type SipChange, type ForwardChange, type PortForwards, planForwards, sameRules, type DomainRules, type IpRules, type RuleHost, type SecurityChange, checkDomainAccess, checkIpAccess, invalidRule, planDomainRules, planIpRules } from "../../network-rules.ts";
import type { EphemeralCpeSession } from "../../protocols/hilink/client.ts";
import { DOMAIN_FILTERS, IP_FILTERS, SECURITY_CONFIG, SECURITY_FEATURES, buildDomainRules, buildIpRules, parseDomainRules, parseIpRules, securityOptions } from "../../protocols/hilink/network-rules.ts";
import { parseHostInfoJson } from "../../protocols/hilink/parsers.ts";
import { getXmlTag } from "../../protocols/hilink/xml.ts";
import { CpeApiError } from "../../session-errors.ts";

/** An opaque version can be returned with masked lists, without exporting a guessable hash of their contents. */
let versionKey: Buffer | undefined;
function version<T extends object>(table: T): T & { revision: string } {
  versionKey ??= randomBytes(32);
  return { ...table, revision: createHmac("sha256", versionKey).update(JSON.stringify(table)).digest("hex") };
}

async function options(session: EphemeralCpeSession) {
  const flags = await session.get(SECURITY_FEATURES);
  let config = "";
  try { config = await session.get(SECURITY_CONFIG); } catch (error) {
    if (!(error instanceof CpeApiError)) throw error;
  }
  return securityOptions(flags, config);
}

async function filterActive(session: EphemeralCpeSession, tag: string): Promise<boolean | null> {
  const xml = await session.get("/api/security/firewall-switch");
  const values = [getXmlTag(xml, "FirewallMainSwitch"), getXmlTag(xml, tag)];
  return values.includes("0") ? false : values.every(v => v === "1") ? true : null;
}

async function protectedHosts(session: EphemeralCpeSession, ctx: AccessRequestContext): Promise<RuleHost[]> {
  const hosts = parseHostInfoJson(await session.get("/api/system/HostInfo"), { sanitize: false });
  const { protectedDevices } = accessGuardFromHosts(hosts, ctx.requesterIp);
  if (!protectedDevices.some(d => d.reason === "daemon-host")) invalidRule("The host list does not identify the machine running FengSui");
  return protectedDevices.flatMap(({ macAddress }) => hosts.filter(h => normalizeMac(h.macAddress) === macAddress).map(h => ({
    macAddress, ipv4Address: h.ipv4Address, ipv6Addresses: h.ipv6Addresses,
  })));
}

export function privateWan(value: string): boolean | null {
  return isIpv4(value) && value !== "0.0.0.0" ? isPrivateOrLanIpv4(value) : null;
}

export async function readPortForwards(session: EphemeralCpeSession): Promise<PortForwards> {
  const limits = await options(session);
  const table = parseForwards(await session.get(VIRTUAL_SERVERS));
  if (!table) invalidRule("Could not read the entire forwarding table");
  let wan = "";
  try { wan = getXmlTag(await session.get("/api/device/information"), "WanIPAddress") ?? ""; }
  catch (error) { if (!(error instanceof CpeApiError)) throw error; }
  return version({ section: "portForward", limit: limits.portForward.limit, ...table, privateWan: privateWan(wan) });
}

async function applyForwards(session: EphemeralCpeSession, check: WriteCheck, change: ForwardChange): Promise<LanResult> {
  const before = await readPortForwards(session);
  const operation = planForwards(before, change);
  if (operation === "unchanged") return { settings: before, changed: false, verified: true };
  if (operation === "check") {
    const pool = parseDhcpPool(await session.get(DHCP_POOL));
    const edits = change.rules.filter(next => !before.rules.some(row => sameRules([row], [next])));
    if (!pool || edits.some(row => !onLan(row.lan, pool.gateway, pool.netmask))) invalidRule("Check the destination on this router's LAN");
    if (edits.some(r => r.macAddress)) {
      const hosts = parseHostInfoJson(await session.get("/api/system/HostInfo"), { sanitize: false });
      if (edits.some(r => r.macAddress && !hosts.some(h => normalizeMac(h.macAddress) === r.macAddress && h.ipv4Address === r.lan))) {
        invalidRule("The selected device's address changed");
      }
    }
  }
  check.endpoints.push(VIRTUAL_SERVERS);
  await session.postXml(VIRTUAL_SERVERS, buildForwards(change.rules, operation === "check"));
  let after: PortForwards | null = null;
  try { after = await readPortForwards(session); } catch { /* accepted but not confirmed */ }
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
  const modules = await read("/api/global/module-switch");
  if (getXmlTag(modules, "lan_ipmodeswitch_enabled") !== "0") {
    const xml = await read("/api/lan/switch-ipmode");
    const mode = getXmlTag(xml, "ipmode");
    if (getXmlTag(xml, "switchmode") !== "2") return "unknown";
    if (mode === "1") return "ipMode";
    if (mode !== "3") return "unknown";
  }
  if (getXmlTag(modules, "bridge_enabled") !== "0") {
    const bridge = getXmlTag(await read("/api/security/bridgemode"), "bridgemode");
    if (bridge === "1") return "bridge";
    if (bridge !== "0") return "unknown";
  }
  if (getXmlTag(modules, "cradle_enabled") !== "0") {
    const status = getXmlTag(await read("/api/cradle/status-info"), "connectstatus");
    if (status === "901") return "ethernet";
    if (status !== "902") return "unknown";
  }
  return null;
}

export async function readSip(session: EphemeralCpeSession): Promise<SipSettings> {
  const settings = parseSip(await session.get(SIP_ALG));
  if (!settings) invalidRule("Cannot read the complete SIP ALG settings");
  return version({ section: "sipAlg", ...settings, conflict: await sipConflict(session) });
}

async function applySip(session: EphemeralCpeSession, check: WriteCheck, change: SipChange): Promise<LanResult> {
  const before = await readSip(session);
  if (before.conflict) invalidRule("SIP ALG is unavailable for this uplink");
  if (change.revision !== before.revision) invalidRule("The SIP ALG settings changed. Refresh first.");
  if (!change.enabled && change.port !== before.port) invalidRule("Keep the current port when disabling SIP ALG");
  if (before.enabled === change.enabled && before.port === change.port) return { settings: before, changed: false, verified: true };
  check.endpoints.push(SIP_ALG);
  await session.postXml(SIP_ALG, { SipStatus: change.enabled ? "1" : "0", SipPort: String(change.port) });
  let after: SipSettings | null = null;
  try { after = await readSip(session); } catch { /* do not retry an accepted change */ }
  const verified = after === null ? null : after.enabled === change.enabled && after.port === change.port;
  settleCheck(check, verified);
  return { settings: after, changed: verified === true, verified: verified === true };
}

type FilterLists = IpRules | DomainRules;

export async function readSecurityRules(session: EphemeralCpeSession, section: FilterLists["section"]): Promise<FilterLists> {
  const flags = await options(session);
  if (section === "domainFilter") {
    const { allow: dual, ...limits } = flags[section];
    const deny = parseDomainRules(await session.get(DOMAIN_FILTERS.deny), "deny", limits.perDevice.deny);
    const allow = dual ? parseDomainRules(await session.get(DOMAIN_FILTERS.allow), "allow", limits.perDevice.allow) : null;
    if (!deny || (dual && !allow)) invalidRule("Cannot read the complete domain lists");
    return version({ section, ...limits, mode: allow?.mode ?? "deny", deny: deny.rules, allow: allow?.rules ?? null,
      active: await filterActive(session, "firewallurlfilterswitch") });
  }
  const { allow: dual, ...limits } = flags[section];
  const deny = parseIpRules(await session.get(IP_FILTERS.deny), "deny");
  const allow = dual ? parseIpRules(await session.get(IP_FILTERS.allow), "allow") : null;
  if (!deny || (dual && !allow)) invalidRule("Cannot read the complete IP filter lists");
  return version({ section, ...limits, mode: allow?.mode ?? "deny", deny: deny.rules, allow: allow?.rules ?? null,
    active: await filterActive(session, "FirewallIPFilterSwitch") });
}

/** Check the saved rules before enabling a switch, even when the list itself did not change. */
export async function checkSecurityActivation(session: EphemeralCpeSession, section: FilterLists["section"], ctx: AccessRequestContext): Promise<void> {
  const before = await readSecurityRules(session, section);
  const hosts = await protectedHosts(session, ctx);
  if (before.section === "domainFilter") checkDomainAccess(before, before.mode, before[before.mode]!, hosts);
  else checkIpAccess(before, { section: before.section, mode: before.mode, rules: before[before.mode]!, revision: before.revision }, hosts);
}

export async function applySecurityRules(session: EphemeralCpeSession, check: WriteCheck, change: SecurityChange, ctx: AccessRequestContext): Promise<LanResult> {
  if (change.section === "sipAlg") return applySip(session, check, change);
  if (change.section === "portForward") return applyForwards(session, check, change);
  const { section, mode, rules } = change;
  const before = await readSecurityRules(session, section);
  const hosts = await protectedHosts(session, ctx);
  let request: Record<string, unknown>;
  let path: string;
  if (change.section === "ipFilter" && before.section === "ipFilter") {
    if (!planIpRules(before, change, hosts)) return { settings: before, changed: false, verified: true };
    path = IP_FILTERS[mode];
    request = buildIpRules(mode, change.rules);
  } else if (change.section === "domainFilter" && before.section === "domainFilter") {
    if (!planDomainRules(before, change, hosts)) return { settings: before, changed: false, verified: true };
    path = DOMAIN_FILTERS[mode];
    request = buildDomainRules(change.rules, before.perDevice[mode]);
  } else invalidRule("Unexpected security panel");
  check.endpoints.push(path);
  await session.postXml(path, request);
  // The chosen endpoint changes currentmode. Check both tables and the switches, without posting again.
  let after: FilterLists | null = null;
  try { after = await readSecurityRules(session, section); } catch { /* accepted but not confirmed */ }
  const { revision: _old, ...table } = before;
  const verified = after === null ? null : after.revision === version({ ...table, mode, [mode]: rules }).revision;
  settleCheck(check, verified);
  return { settings: after, changed: verified === true, verified: verified === true };
}
