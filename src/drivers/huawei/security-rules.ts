import { createHmac, randomBytes } from "node:crypto";
import { type AccessRequestContext, accessGuardFromHosts } from "../../access-control.ts";
import { normalizeMac } from "../../access-state.ts";
import { type WriteCheck, settleCheck } from "../../device-access.ts";
import type { LanResult } from "../../lan-settings.ts";
import { type DomainRules, type IpRules, type RuleHost, type SecurityChange, checkDomainAccess, checkIpAccess, invalidRule, planDomainRules, planIpRules } from "../../network-rules.ts";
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
