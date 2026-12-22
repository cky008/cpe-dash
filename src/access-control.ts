import type { FirewallTable, WifiFilterPolicy } from "./access-state.ts";
import { mappedIpv4 } from "./lan-address.ts";
import net from "node:net";
import { type AccessGuard, type ProtectedDevice, type TimeRule, type WifiMacFilterState, normalizeMac } from "./access-plan.ts";
import type { TerminalHostEntry } from "./cpe-domain.ts";

/**
 * Device access control, the part every brand shares: what a reading of it looks like, and which
 * devices a change must never cut off. How a router is asked and told is its driver's (the
 * H168-383: `src/drivers/huawei/access-control.ts`).
 */

export interface TimeRulesState {
  revision?: string;
  /** `false` when the firmware does not answer `/api/timerule/timerule`. */
  supported: boolean;
  /** A definite "unsupported" response. Missing data or a denied read never qualifies. */
  knownAbsent?: true;
  /** `TimeRuleMaxNum` (16 on the H168-383). */
  maxRules: number;
  rules: TimeRule[];
}

export interface TimeRuleResult extends TimeRulesState {
  verified: boolean;
}

export interface FirewallView extends FirewallTable {
  revision?: string;
  mainSwitch: boolean | null;
  macFilterSwitch: boolean | null;
}

export interface FirewallResult {
  before: FirewallTable;
  after: FirewallView | null;
  changed: boolean;
  verified: boolean;
}

/** Local only. A device chooses its own name. Do not copy names into audit summaries. */
export interface FirewallEvent {
  macAddress: string;
  name: string;
  channel: string;
  actor: string;
  atIso: string;
  policy: FirewallTable["policy"];
  action: "add" | "remove";
}

export interface FirewallJournal {
  firewallHistory?: FirewallEvent[];
  /** The original verified add of each current row, independent of recent activity. */
  firewallNotes?: FirewallEvent[];
}

/** A complete read retires notes for rows removed outside FengSui. A missing read proves nothing. */
export function firewallNotes(table: FirewallTable | null | undefined, journal: FirewallJournal, additions: FirewallEvent[] = []): FirewallEvent[] {
  const prior = journal.firewallNotes ?? journal.firewallHistory ?? [];
  if (!table) return journal.firewallNotes ?? [];
  const events = [...additions, ...prior];
  return table.entries.flatMap(row => {
    const event = events.find(e => e.policy === table.policy && e.macAddress === row.macAddress);
    return event?.action === "add" ? [event] : [];
  });
}

export interface AccessControlSnapshot extends FirewallJournal {
  /** Opaque binding of this read to one observation of the router. No device ID leaves the daemon. */
  routerRevision?: string;
  capturedAtIso: string;
  capturedAtMs: number;
  /**
   * When each part was last read from the router. Left out: all of them at `capturedAtMs`, one full
   * read. Present once a write folded its own read-back in (`capturedAtMs` then marks that change); a
   * part missing from it has no usable reading now.
   */
  readAtMs?: { wifi?: number; timeRules?: number; firewall?: number };
  wifiMacFilter: WifiMacFilterState;
  wifiUnavailable?: boolean;
  firewallMacFilter?: FirewallView | null;
  timeRules: TimeRulesState;
}

export interface AccessRequestContext {
  expectedRouter?: string;
  expectedRevision?: string;
  /** Client address of the HTTP request (exact, not the rate-limit bucket); `null` for calls without an HTTP peer. */
  requesterIp: string | null;
  /** A device chosen by IPv4 must still own that address in the writing session. */
  expectedHost?: { ipv4Address: string; macAddress: string };
  /** Internal only. Reserve the exact transition after the last live checks and before its one POST. */
  schedule?: ScheduledWrite;
  /** Evaluate inside the queued session. A previous edit may have removed a row while this one waited. */
  restoreSlots?: () => AccessGuard["restoreSlots"];
  /** Check the effect of this edit on schedules owned by the other list. */
  protectSchedules?: (wouldRestrict: (macAddress: string) => boolean) => void;
}

export interface ScheduledTarget {
  layer: "wifi" | "firewall";
  policy: WifiFilterPolicy;
  macAddress: string;
}

export interface ListPosition { blocked: boolean; name: string }

export interface ScheduledWrite {
  /** Restore the original row even if the device has left this Wi-Fi network. */
  restoring?: boolean;
  target: ScheduledTarget;
  /** Repeat the preflight checks in the final session without querying an unsupported list. */
  checkFirewall?: boolean;
  preferNative?: boolean;
  originalRequesterIp?: string;
  expected: ListPosition;
  prepare(): Promise<void>;
  /** Called synchronously after the router token is ready and before the setting leaves. */
  checkBeforeSend(): void;
}

function isWireless(host: TerminalHostEntry): boolean {
  return host.medium === "WIFI_2_4G" || host.medium === "WIFI_5G" || host.medium === "WIFI_OTHER";
}

/**
 * One spelling per address: IPv4-mapped IPv6 as the IPv4 it carries, any other IPv6 in its canonical form (the URL
 * parser writes `2001:0DB8:0:0:0:0:0:20` and `2001:db8::20` alike), so the requester is found however either side
 * wrote it.
 */
export function canonicalAddress(ip: string): string {
  const plain = ip.trim().toLowerCase();
  if (net.isIP(plain) !== 6) return plain;
  try {
    const canonical = new URL(`http://[${plain}]/`).hostname.slice(1, -1);
    return mappedIpv4(canonical) ?? canonical;
  } catch {
    return plain;
  }
}

function sameAddress(a: string, b: string): boolean {
  return canonicalAddress(a) === canonicalAddress(b);
}

/** An address can be leased to a new device. Never take the first match in a mixture of
 * old leases, and never resolve two live owners or a missing MAC to a writable device. */
export function onlineHost(hosts: readonly TerminalHostEntry[], ipv4Address: string): TerminalHostEntry | null {
  if (net.isIP(ipv4Address) !== 4 || ipv4Address === "0.0.0.0") return null;
  return uniqueAddressOwner(hosts, ipv4Address);
}

/** Match a known device in both directions. One live row may have several IPv6 addresses. */
export function uniqueAddressOwner(hosts: readonly TerminalHostEntry[], address: string): TerminalHostEntry | null {
  const ip = canonicalAddress(address);
  const found = hosts.filter(h => h.active && (ip.includes(":")
    ? h.ipv6Addresses.some(v6 => canonicalAddress(v6) === ip)
    : h.ipv4Address === ip));
  const owner = found[0];
  const mac = owner && normalizeMac(owner.macAddress);
  if (!owner || !mac || found.length !== 1) return null;
  return hosts.some(h => h !== owner && h.active && normalizeMac(h.macAddress) === mac) ? null : owner;
}

/**
 * Devices a change must never cut off: the router marks the host that requested HostInfo
 * (`IsLocalDevice`), which for FengSui is the machine running the daemon; the request's client
 * address identifies the sender's device when it is a LAN host (not behind a proxy or Tailscale).
 */
export function accessGuardFromHosts(hosts: ReadonlyArray<TerminalHostEntry>, requesterIp: string | null, otherPeer?: string): AccessGuard {
  const protectedDevices: ProtectedDevice[] = [];
  // Do not exclude a protected device from an allow list unless we know it is wired.
  const wireless = new Set(hosts.filter(h => !h.medium.startsWith("LAN_")).map(h => normalizeMac(h.macAddress)));
  let unresolved = false;
  const add = (host: TerminalHostEntry, reason: ProtectedDevice["reason"]): void => {
    const macAddress = normalizeMac(host.macAddress);
    if (!macAddress) unresolved = true;
    else if (!protectedDevices.some((d) => d.macAddress === macAddress)) {
      protectedDevices.push({ macAddress, reason, wireless: wireless.has(macAddress) });
    }
  };
  for (const host of hosts) if (host.isLocalDevice) add(host, "daemon-host");
  for (const address of new Set([requesterIp, otherPeer])) {
    if (!address || !net.isIP(address)) continue;
    for (const h of hosts) {
      if (sameAddress(h.ipv4Address, address) || h.ipv6Addresses.some((ip) => sameAddress(ip, address))) add(h, "requester");
    }
  }
  const onlineWifiMacs = hosts
    .filter((h) => h.active && isWireless(h))
    .map((h) => normalizeMac(h.macAddress))
    .filter((mac): mac is string => mac !== null);
  return { protectedDevices, onlineWifiMacs, ...(unresolved ? { unresolved: true } : {}) };
}
