import { type DomainRules, type IpRules, type PortForwards, type SipSettings, readRevision } from "./network-rules.ts";
import { normalizeMac } from "./access-state.ts";
import { CpeControlValidationError } from "./control-error.ts";
import { type Fields, ipNumber, isHostIp, isIpv4, oneOf, optionalString, requiredString } from "./input/fields.ts";

/** One panel reads only its own section. Router settings never travel in a URL. */
export const LAN_SECTIONS = ["dhcp", "ipFilter", "domainFilter", "portForward", "upnpMappings", "sipAlg", "routerLog"] as const;
export type LanSection = (typeof LAN_SECTIONS)[number];
export function isLanSection(section: string): section is LanSection {
  return (LAN_SECTIONS as readonly string[]).includes(section);
}

export interface RouterLog {
  section: "routerLog";
  lineCount: number;
  lines: string[];
  truncated: boolean;
  redacted: boolean;
}

export interface UpnpEntry {
  protocol: "TCP" | "UDP";
  internalClient: string;
  internalPort: number;
  externalPort: number;
  description: string;
}

export interface UpnpMappings {
  section: "upnpMappings";
  enabled: boolean;
  entries: UpnpEntry[];
}

export const readLanSection = (args: Fields): LanSection => oneOf(args, "section", LAN_SECTIONS);

export interface DhcpPool {
  enabled: boolean;
  gateway: string;
  netmask: string;
  start: string;
  end: string;
  leaseSeconds: number | null;
  dns: string[];
}

export interface Reservation {
  macAddress: string;
  ipAddress: string;
  name: string;
}

export interface DhcpSettings {
  revision: string;
  section: "dhcp";
  pool: DhcpPool | null;
  reservations: Reservation[] | null;
}

export type LanSettings = DhcpSettings | IpRules | DomainRules | PortForwards | UpnpMappings | SipSettings | RouterLog;
export interface LanResult {
  settings: LanSettings | null;
  changed: boolean;
  verified: boolean;
  /** The reservation is saved, but the router did not keep the name it was given. Never carries the name. */
  nameReplaced?: true;
}

export type ReservationChange = { expectedIp?: string; revision?: string } & (
  { action: "reserve"; macAddress: string; ipAddress: string; name?: string; currentIp?: string } |
  { action: "remove"; macAddress: string }
);
export const MAX_RESERVATIONS = 32;

export { ipNumber, isHostIp };

/** A usable LAN address, with a contiguous mask and room for both a gateway and a host. */
export function onLan(ip: string, gateway: string, mask: string): boolean {
  if (!isHostIp(ip) || !isHostIp(gateway) || !isIpv4(mask)) return false;
  const inverse = 0xffffffff - ipNumber(mask);
  if (inverse < 3 || inverse === 0xffffffff || (inverse & (inverse + 1)) !== 0) return false;
  const first = (ipNumber(gateway) & ~inverse) >>> 0;
  const usable = (v: string) => ipNumber(v) > first && ipNumber(v) < first + inverse;
  return usable(gateway) && usable(ip) && ip !== gateway;
}

export function readReservation(args: Fields): ReservationChange {
  const action = oneOf(args, "action", ["reserve", "remove"] as const);
  const macAddress = normalizeMac(requiredString(args, "macAddress", 17));
  if (!macAddress) throw new CpeControlValidationError("Enter a unicast MAC address");
  const expectedIp = optionalString(args, "expectedIp", 15);
  if (expectedIp && !isHostIp(expectedIp)) throw new CpeControlValidationError("Check the previous address");
  const checked = {
    ...(expectedIp === undefined ? {} : { expectedIp }),
    ...(args["revision"] === undefined ? {} : { revision: readRevision(args) }),
  };
  // An explicit source lease is meaningful only on the router whose
  // reservation table the caller reviewed. Preserve unversioned API behavior.
  const currentIp = args["currentIp"] === undefined ? undefined : requiredString(args, "currentIp", 15);
  if (currentIp !== undefined && (action !== "reserve" || !checked.revision || !isHostIp(currentIp))) {
    throw new CpeControlValidationError("Check the current device address and DHCP revision");
  }
  if (action === "remove") return { action, macAddress, ...checked };
  const ipAddress = requiredString(args, "ipAddress", 15);
  if (!isHostIp(ipAddress)) throw new CpeControlValidationError("Enter a host IPv4 address");
  const name = optionalString(args, "name", 64)?.trim();
  if (name && /[\u0000-\u001f\u007f]/u.test(name)) throw new CpeControlValidationError("Invalid reservation name");
  return { action, macAddress, ipAddress, ...checked, ...(currentIp ? { currentIp } : {}), ...(name === undefined ? {} : { name }) };
}

export function sameReservations(a: Reservation[], b: Reservation[]): boolean {
  return a.length === b.length && a.every(row => b.some(other =>
    row.macAddress === other.macAddress && row.ipAddress === other.ipAddress && row.name === other.name));
}

/** The same MAC and IP pairs. The router may store the device's own hostname in place of the name it was sent. */
export function sameBindings(a: Reservation[], b: Reservation[]): boolean {
  return a.length === b.length && a.every(row => b.some(other => row.macAddress === other.macAddress && row.ipAddress === other.ipAddress));
}

export function planReservation(
  list: Reservation[], pool: DhcpPool, change: ReservationChange,
  hosts: ReadonlyArray<{ active: boolean; macAddress: string; ipv4Address: string }>,
): Reservation[] | null {
  const macAddress = change.macAddress;
  const old = list.find(e => e.macAddress === macAddress);
  if (change.expectedIp !== undefined && change.expectedIp !== (old?.ipAddress ?? "")) {
    throw new CpeControlValidationError("The reservation changed. Refresh DHCP before editing it.");
  }
  if (change.action === "remove") return old ? list.filter(e => e !== old) : null;
  const { ipAddress } = change;
  if (!pool.enabled || !onLan(ipAddress, pool.gateway, pool.netmask)) throw new CpeControlValidationError("Choose an address on this router's DHCP network");
  if (list.some(e => e !== old && e.ipAddress === ipAddress) ||
      hosts.some(h => h.active && h.ipv4Address === ipAddress && normalizeMac(h.macAddress) !== macAddress)) {
    throw new CpeControlValidationError("This address is already in use");
  }
  if (!old && list.length >= MAX_RESERVATIONS) throw new CpeControlValidationError("The reservation list is full");
  const next = { macAddress, ipAddress, name: change.name ?? old?.name ?? "" };
  if (old && old.ipAddress === ipAddress && old.name === next.name) return null;
  return old ? list.map(e => e === old ? next : e) : [...list, next];
}
