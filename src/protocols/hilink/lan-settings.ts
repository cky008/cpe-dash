import { normalizeMac } from "../../access-state.ts";
import { type DhcpPool, type Reservation, MAX_RESERVATIONS, isHostIp, ipNumber, onLan } from "../../lan-settings.ts";
import { leaf, readTableXml, tableFields } from "./table-xml.ts";
import { getXmlTag } from "./xml.ts";

export const DHCP_POOL = "/api/dhcp/settings";
export const RESERVATIONS = "/api/dhcp/static-addr-info";

export function parseDhcpPool(xml: string): DhcpPool | null {
  const get = (key: string) => getXmlTag(xml, key)?.trim() ?? "";
  const gateway = get("DhcpIPAddress");
  const netmask = get("DhcpLanNetmask");
  const start = get("DhcpStartIPAddress");
  const end = get("DhcpEndIPAddress");
  const status = get("DhcpStatus");
  if ((status !== "1" && status !== "0") || !onLan(start, gateway, netmask) || !onLan(end, gateway, netmask) || ipNumber(start) > ipNumber(end)) return null;
  const seconds = Number(get("DhcpLeaseTime"));
  return { gateway, netmask, start, end, enabled: status === "1", leaseSeconds: Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null,
    dns: [get("PrimaryDns"), get("SecondaryDns")].filter(isHostIp) };
}

/** The page writes every row, but has no field for disabling one. Preserve an unfamiliar list by refusing the edit. */
export function parseReservations(xml: string): Reservation[] | null {
  const hosts = tableFields(readTableXml(xml), ["Hosts"])?.get("Hosts");
  if (!hosts || hosts.text || hosts.children.length > MAX_RESERVATIONS) return null;
  const rows: Reservation[] = [];
  for (const host of hosts.children) {
    if (host.tag !== "Host") return null;
    const fields = tableFields(host, ["ID", "HostIndex", "HostEnabled", "HostHw", "HostIp", "hostname"]);
    const macAddress = normalizeMac(leaf(fields, "HostHw") ?? "");
    const ipAddress = leaf(fields, "HostIp") ?? "";
    const name = leaf(fields, "hostname");
    if (!fields || [...fields.values()].some(f => f.children.length) || !macAddress || !isHostIp(ipAddress) ||
        leaf(fields, "HostEnabled") !== "1" || name === undefined || name.length > 256 || /[\u0000-\u001f\u007f]/u.test(name) ||
        rows.some(r => r.macAddress === macAddress || r.ipAddress === ipAddress)) return null;
    rows.push({ macAddress, ipAddress, name });
  }
  return rows;
}

export function buildReservations(entries: Reservation[]) {
  return { Hosts: { Host: entries.map((e, index) => ({ index: index + 1, hostname: e.name, HostHw: e.macAddress, HostIp: e.ipAddress })) } };
}
