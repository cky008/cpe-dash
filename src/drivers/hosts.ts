import { normalizeMac } from "../access-state.ts";
import { type TerminalTopologySnapshot, topologySnapshot } from "../cpe-domain.ts";
import type { TerminalAccessMedium, TerminalHostEntry } from "../cpe-domain.ts";
import { trackHostName } from "../host-name.ts";
import { sanitizeFreeText } from "../sanitize.ts";
import { stripInvalidControlChars } from "../text-sanitize.ts";
import type { DriverHost } from "./types.ts";
import { ipv4Of, ipv6Of } from "../protocols/values.ts";

const MAX_HOSTS = 256;

function countsWithoutMac(host: DriverHost): boolean {
  return !!(ipv4Of(host.ipv4) || host.ipv6.some(ip => ipv6Of(ip)) || (host.link && nameOf(host.name)));
}

/** Skip empty rows before applying the display limit. Check MACs beyond
 * that limit too, without constructing additional device records. */
export function collectHosts(hosts: DriverHost[]): (raw: string, make: () => DriverHost) => void {
  const seen = new Map<string, DriverHost>();
  return (raw, make) => {
    const mac = normalizeMac(raw);
    const previous = mac && seen.get(mac);
    if (previous) {
      previous.ambiguousMac = true;
      return;
    }
    if (hosts.length >= MAX_HOSTS) return;
    const host = make();
    if (mac) seen.set(mac, host);
    else if (!countsWithoutMac(host)) return;
    hosts.push(host);
  };
}

/**
 * Connected devices of a router of a driver family in the shape the HiLink stack hands the console:
 * each MAC checked and written the one way (a device the router lists twice, wired and on Wi-Fi or in
 * two lists, is one device, the first listing kept), names and addresses bounded. A router that lists
 * a device without saying how it is connected (a DHCP lease) gives it the `UNKNOWN` link, never a
 * guessed one. Names come from the devices themselves: untrusted text, shown as text only.
 */

const MAX_NAME = 64;

const MEDIUM: Readonly<Record<NonNullable<DriverHost["link"]>, TerminalAccessMedium>> = { lan: "LAN_OTHER", wifi: "WIFI_OTHER", wifi_2_4: "WIFI_2_4G", wifi_5: "WIFI_5G" };

function nameOf(raw: string | null): string {
  // The same cleaning as a HiLink host name: no control characters, nothing that looks like a secret
  const name = raw === null ? "" : sanitizeFreeText(stripInvalidControlChars(raw.slice(0, 4 * MAX_NAME))).trim().slice(0, MAX_NAME);
  return name === "*" ? "" : name;
}

function entryOf(host: DriverHost, mac: string, active: boolean): TerminalHostEntry {
  const medium = host.link === null ? "UNKNOWN" : MEDIUM[host.link];
  const ipv6 = host.ipv6.map((address) => ipv6Of(address)).filter((address): address is string => address !== null).slice(0, 8);
  const wifi = medium === "WIFI_2_4G" || medium === "WIFI_5G" || medium === "WIFI_OTHER";
  return {
    macAddress: mac,
    displayName: nameOf(host.name),
    ...(host.ambiguousMac ? { ambiguousMac: true } : {}),
    active,
    interfaceType: host.link === null ? "" : wifi ? "Wireless" : "Ethernet",
    layer2Interface: "",
    frequency: medium === "WIFI_2_4G" ? "2.4GHz" : medium === "WIFI_5G" ? "5GHz" : medium === "WIFI_OTHER" ? host.frequency ?? "" : "",
    medium,
    negotiatedRateMbps: null,
    rssi: wifi && host.rssiDbm !== null && host.rssiDbm < 0 && host.rssiDbm > -120 ? Math.round(host.rssiDbm) : null,
    ipv4Address: ipv4Of(host.ipv4) ?? "",
    ipv6Addresses: ipv6,
    ipv6Active: ipv6.length > 0,
    addressSource: host.leaseSec !== null ? "DHCP" : "",
    leaseTimeRemainingSec: host.leaseSec !== null && host.leaseSec >= 0 ? Math.round(host.leaseSec) : null,
    associatedTimeSec: host.connectedSec !== null && host.connectedSec >= 0 ? Math.round(host.connectedSec) : null,
    isLocalDevice: false,
  };
}

/** A DHCP lease can outlast the connection. Keep its addresses without claiming a live link. */
export function driverTopologySnapshot(hosts: ReadonlyArray<DriverHost>, source?: "dhcp-leases"): TerminalTopologySnapshot {
  const seen = new Map<string, TerminalHostEntry>();
  const entries: TerminalHostEntry[] = [];
  const unidentified: TerminalAccessMedium[] = [];
  for (const host of hosts) {
    const mac = normalizeMac(host.mac);
    const previous = mac && seen.get(mac);
    if (previous) {
      previous.ambiguousMac = true;
      continue;
    }
    // Scan the remaining MACs for duplicates even after the visible cap.
    if (entries.length + unidentified.length >= MAX_HOSTS) continue;
    if (mac === null) {
      // Ignore empty table rows. A live station with a real address or a named link
      // still contributes to the count, never to the list of access-control targets.
      if (source !== "dhcp-leases" && countsWithoutMac(host)) {
        unidentified.push(host.link === null ? "UNKNOWN" : MEDIUM[host.link]);
      }
      continue;
    }
    const entry = trackHostName(entryOf(host, mac, source !== "dhcp-leases"), host.name ?? "");
    seen.set(mac, entry);
    entries.push(entry);
  }
  if (source === "dhcp-leases") {
    const snapshot = topologySnapshot(entries, { topLevelNodes: entries.length, totalActiveNodes: 0, meshChildNodes: 0, ethernetNodes: 0, wirelessNodes: 0 });
    return { ...snapshot, source };
  }
  const media = [...entries.map(e => e.medium), ...unidentified];
  return topologySnapshot(entries, {
    topLevelNodes: media.length, totalActiveNodes: media.length, meshChildNodes: 0,
    ethernetNodes: media.filter(m => m.startsWith("LAN_")).length,
    wirelessNodes: media.filter(m => m.startsWith("WIFI_")).length,
  }, unidentified);
}
