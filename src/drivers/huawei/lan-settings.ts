import { globalMenu } from "../../device-profile.ts";
import { readSip, readPortForwards, readSecurityRules, versionedLan } from "./security-rules.ts";
import { type AccessRequestContext, accessGuardFromHosts, canonicalAddress, onlineHost } from "../../access-control.ts";
import { completeAccessGuard, normalizeMac } from "../../access-plan.ts";
import { CpeControlValidationError } from "../../control-error.ts";
import { type WriteCheck, settleCheck } from "../../device-access.ts";
import { type DhcpSettings, type LanResult, type LanSection, type LanSettings, type ReservationChange, planReservation, sameBindings } from "../../lan-settings.ts";
import type { EphemeralCpeSession } from "../../protocols/hilink/client.ts";
import { ROUTER_LOG, parseRouterLog, UPNP_MAPPINGS, parseUpnpMappings, DHCP_POOL, RESERVATIONS, buildReservations, parseDhcpPool, parseReservations } from "../../protocols/hilink/lan-settings.ts";
import { parseHostInfoJson } from "../../protocols/hilink/parsers.ts";
import { SECURITY_FEATURES } from "../../protocols/hilink/network-rules.ts";
import { readTableXml, singleField } from "../../protocols/hilink/table-xml.ts";
import { CpeApiError } from "../../session-errors.ts";

/** A missing section must not take its neighbouring read away. */
async function optional(session: EphemeralCpeSession, path: string): Promise<string> {
  try {
    return await session.get(path);
  } catch (error) {
    if (error instanceof CpeApiError) return "";
    throw error;
  }
}

async function dhcp(session: EphemeralCpeSession, scope: string): Promise<DhcpSettings> {
  const pool = parseDhcpPool(await optional(session, DHCP_POOL));
  const reservations = parseReservations(await optional(session, RESERVATIONS));
  return versionedLan(session, scope, { section: "dhcp", pool, reservations });
}

export async function fetchLanSettings(session: EphemeralCpeSession, section: LanSection, scope = ""): Promise<LanSettings | null> {
  switch (section) {
    case "routerLog": {
      const menu = globalMenu(await optional(session, "/config/global/config.xml"));
      if (!menu || menu.truncated) return null;
      const flags = menu.leaves.filter(item => item.path === "systemlog_enabled");
      if (flags.length !== 1 || flags[0]?.raw.trim() !== "1") return null;
      return parseRouterLog(await optional(session, ROUTER_LOG));
    }
    case "upnpMappings": {
      if (singleField(readTableXml(await optional(session, SECURITY_FEATURES)), "upnp_portmapping_display") !== "1") return null;
      const status = singleField(readTableXml(await optional(session, "/api/security/upnp")), "UpnpStatus");
      if (status === "0") return { section, enabled: false, entries: [] };
      if (status !== "1") return null;
      const entries = parseUpnpMappings(await optional(session, UPNP_MAPPINGS));
      return entries && { section, enabled: true, entries };
    }
    case "sipAlg": return readSip(session, scope);
    case "dhcp": return dhcp(session, scope);
    case "portForward": return readPortForwards(session, scope);
    case "domainFilter":
    case "ipFilter": return readSecurityRules(session, section, scope);
  }
}

/** Record only the path and the result. Uncertain read-back must never trigger a second POST. */
async function replaceTable<T>(
  session: EphemeralCpeSession, check: WriteCheck, path: string, request: Record<string, unknown>,
  parse: (xml: string) => T | null, matches: (actual: T) => boolean, view: (actual: T) => LanSettings,
): Promise<LanResult> {
  check.endpoints.push(path);
  await session.postXml(path, request);
  let after: T | null = null;
  try { after = parse(await session.get(path)); } catch { /* the command was already accepted */ }
  const verified = after === null ? null : matches(after);
  settleCheck(check, verified);
  return { settings: after === null ? null : view(after), changed: verified === true, verified: verified === true };
}

export async function applyReservation(session: EphemeralCpeSession, check: WriteCheck, change: ReservationChange, ctx: AccessRequestContext, scope = ""): Promise<LanResult> {
  const before = await dhcp(session, scope);
  if (change.revision !== undefined && change.revision !== before.revision) {
    throw new CpeControlValidationError("The router or its DHCP settings changed. Refresh DHCP before editing.");
  }
  if (!before.pool || !before.reservations) throw new CpeControlValidationError("Could not read the complete DHCP configuration");
  const hosts = parseHostInfoJson(await session.get("/api/system/HostInfo"), { sanitize: false });
  const guard = accessGuardFromHosts(hosts, ctx.requesterIp);
  if (!completeAccessGuard(guard)) throw new CpeControlValidationError("The host list cannot protect the requester and the machine running FengSui");
  if (change.action === "reserve") {
    const { ipAddress, macAddress } = change;
    const peer = canonicalAddress(ctx.requesterIp ?? "");
    const owner = onlineHost(hosts, ipAddress);
    // A console edit binds the device to its original lease, independently
    // of the new address. Older revision-bound clients reserve the lease itself.
    const source = change.currentIp === undefined ? owner : onlineHost(hosts, change.currentIp);
    if (change.revision !== undefined && (!source || normalizeMac(source.macAddress) !== macAddress)) {
      throw new CpeControlValidationError("The device at this address changed. Refresh the connected devices and confirm again.");
    }
    const protectedDevice = guard.protectedDevices.some(d => d.macAddress === macAddress);
    const protectedIp = peer === ipAddress || hosts.some(h => h.isLocalDevice && h.ipv4Address === ipAddress);
    if ((protectedDevice || protectedIp) && (!owner || normalizeMac(owner.macAddress) !== macAddress ||
        hosts.some(h => h.ipv4Address === ipAddress && (h.isLocalDevice || peer === ipAddress) && normalizeMac(h.macAddress) !== macAddress))) {
      throw new CpeControlValidationError("Cannot change a protected device's address");
    }
  }
  const next = planReservation(before.reservations, before.pool, change, hosts);
  if (!next) return { settings: before, changed: false, verified: true };
  const result = await replaceTable(session, check, RESERVATIONS, buildReservations(next), parseReservations,
    actual => sameBindings(next, actual), reservations => versionedLan(session, scope, { section: "dhcp", pool: before.pool, reservations }));
  const saved = result.verified && result.settings?.section === "dhcp"
    ? result.settings.reservations?.find(row => row.macAddress === change.macAddress) : undefined;
  return change.action === "reserve" && change.name && saved && saved.name !== change.name ? { ...result, nameReplaced: true } : result;
}
