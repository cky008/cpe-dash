import { stripDisplayHazards } from "../../text-sanitize.ts";
import { normalizeMac } from "../../access-state.ts";
import { type UpnpEntry, type RouterLog, type DhcpPool, type Reservation, MAX_RESERVATIONS, isHostIp, ipNumber, onLan } from "../../lan-settings.ts";
import { leaf, readTableXml, singleField, tableFields, type TableNode } from "./table-xml.ts";

export const DHCP_POOL = "/api/dhcp/settings";
export const RESERVATIONS = "/api/dhcp/static-addr-info";

export function parseDhcpPool(xml: string): DhcpPool | null {
  const pool = readTableXml(xml);
  const keys = new Set(["DhcpIPAddress", "DhcpLanNetmask", "DhcpStartIPAddress", "DhcpEndIPAddress", "DhcpStatus"]);
  const nested = (node: TableNode): boolean => node.children.some(child => keys.has(child.tag) || nested(child));
  if (!pool || pool.children.some(nested)) return null;
  const get = (key: string) => singleField(pool, key) ?? "";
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

export const UPNP_MAPPINGS = "/api/ntwk/lan_upnp_portmapping";

/** Read-only. A missing table does not mean that no device has opened a port. */
export function parseUpnpMappings(xml: string): UpnpEntry[] | null {
  const values = readTableXml(xml)?.children.filter(c => c.tag === "upnpportmappings");
  const list = values?.[0];
  if (!list || values?.length !== 1 || list.text || list.children.length > 512) return null;
  const rows: UpnpEntry[] = [];
  const port = (value: string) => /^[1-9]\d{0,4}$/.test(value) && +value < 65536 ? +value : 0;
  for (const entry of list.children) {
    if (entry.tag !== "upnpportmapping" || entry.text) return null;
    const get = (tag: string) => {
      const match = entry.children.filter(node => node.tag === tag);
      return match.length === 1 && !match[0]!.children.length ? match[0]!.text : "";
    };
    const internalClient = get("internalclient");
    const protocol = get("protocol").toUpperCase();
    const externalPort = port(get("externalport"));
    const internalPort = port(get("internalport"));
    if (!isHostIp(internalClient) || (protocol !== "TCP" && protocol !== "UDP") || !externalPort || !internalPort) return null;
    const description = stripDisplayHazards(get("portmappingdesc")).trim().slice(0, 256);
    rows.push({ internalClient, protocol, externalPort, internalPort, description });
  }
  return rows;
}

export const SIP_ALG = "/api/security/sip";

export function parseSip(xml: string): { enabled: boolean; port: number } | null {
  const fields = tableFields(readTableXml(xml), ["SipStatus", "SipPort"]);
  const status = leaf(fields, "SipStatus");
  const port = leaf(fields, "SipPort");
  if ((status !== "0" && status !== "1") || !port || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return null;
  return { enabled: status === "1", port: Number(port) };
}

export const ROUTER_LOG = "/api/log/loginfo";

/** Only LogContent is displayed. The router can send literal backslash-n or actual line breaks. */
export function parseRouterLog(xml: string): RouterLog | null {
  const fields = tableFields(readTableXml(xml), ["DisplayLevel", "DisplayType", "LogContent"]);
  const content = leaf(fields, "LogContent");
  if (content === undefined) return null;
  const lines: string[] = [];
  let left = 32_000;
  let truncated = false;
  const text = stripDisplayHazards(content).replace(/(?:\\r)?\\n|\r\n?/g, "\n");
  for (const match of text.matchAll(/[^\n]+/g)) {
    const line = match[0].trim();
    if (!line) continue;
    if (lines.length === 200 || left <= 0) { truncated = true; break; }
    const value = line.slice(0, Math.min(1024, left)).replace(/[\ud800-\udfff]/gu, "\ufffd");
    truncated ||= value.length < line.length;
    lines.push(value);
    left -= value.length;
  }
  return { section: "routerLog", lines, lineCount: lines.length, truncated, redacted: false };
}
