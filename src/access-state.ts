/**
 * Wi-Fi MAC filter state and the two checks every view needs (is this device blocked, what MAC is
 * this). Imports nothing: the dashboard's first paint bundles only this, while the planner
 * (src/access-plan.ts) loads with the access-control panel.
 *
 * Router model (firmware 4.4.0.1, `GET /api/wlan/multi-macfilter-settings-ex`): one router-wide
 * switch (`enable`) and policy (`wifimacfilterstatus`: 1 = whitelist, 2 = blacklist), with the two
 * lists stored separately.
 */

export type WifiFilterPolicy = "allow" | "deny";
export type WifiFilterMode = "off" | WifiFilterPolicy;

export interface MacFilterEntry {
  /** Upper-case, colon-separated unicast MAC. */
  macAddress: string;
  /** Label stored next to the MAC on the router (its hostname). */
  name: string;
}

export interface FirewallEntry {
  macAddress: string;
  active: boolean;
}

export interface FirewallTable {
  policy: WifiFilterPolicy;
  entries: FirewallEntry[];
  maxEntries: number;
}

export const FIREWALL_CAPACITY = 32;

/** The firewall is independent of Wi-Fi association. Only enabled rows take effect. */
export function firewallDenies(table: FirewallTable, macAddress: string): boolean {
  const mac = normalizeMac(macAddress);
  return mac !== null && table.entries.some(e => e.active && e.macAddress === mac) === (table.policy === "deny");
}

export interface WifiMacFilterState {
  revision?: string;
  /** Router-wide switch; while `false` the stored lists block nobody. */
  enabled: boolean;
  /** List the router enforces while enabled. */
  policy: WifiFilterPolicy;
  allowList: MacFilterEntry[];
  denyList: MacFilterEntry[];
  /** `wifimaxmacfilternum` (64 on the H168-383) per list. */
  maxEntries: number;
}

/** Normalize to `AA:BB:CC:DD:EE:FF`; `null` for malformed, all-zero, broadcast or multicast MACs. */
export function normalizeMac(raw: string): string | null {
  const parts = raw.trim().split(/[:-]/);
  if (parts.length !== 6 || parts.some((p) => !/^[0-9A-Fa-f]{2}$/.test(p))) return null;
  const mac = parts.join(":").toUpperCase();
  const firstOctet = Number.parseInt(parts[0] ?? "", 16);
  if (mac === "00:00:00:00:00:00" || (firstOctet & 1) === 1) return null;
  return mac;
}

/** Only use the name the router supplied when automatically naming an
 * entry that will leave FengSui. A deliberately empty label stays empty. */
export function routerLabel(host?: { displayName: string; routerDisplayName?: string }): string {
  return host?.routerDisplayName ?? host?.displayName ?? "";
}

export function wifiFilterMode(state: WifiMacFilterState): WifiFilterMode {
  return state.enabled ? state.policy : "off";
}

/** Whether the Wi-Fi MAC filter keeps this device off Wi-Fi right now. */
export function isDeviceBlocked(state: WifiMacFilterState, macAddress: string): boolean {
  const mac = normalizeMac(macAddress);
  if (!state.enabled || !mac) return false;
  const listed = (list: ReadonlyArray<MacFilterEntry>): boolean => list.some((e) => e.macAddress === mac);
  return state.policy === "deny" ? listed(state.denyList) : !listed(state.allowList);
}

/** A router can retain an offline row after the same device changes links.
 * Use one representative for selection and naming. Keep all raw rows for
 * protection: a second row may identify the requester or a wireless link. */
export function accessHosts<T extends { macAddress: string; medium: string; active: boolean }>(hosts: readonly T[]): Map<string, T> {
  const result = new Map<string, T>();
  const priority = (h: T) => {
    const wifi = h.medium.startsWith("WIFI");
    const lan = h.medium.startsWith("LAN");
    // A conflicting online wired row rules out Wi-Fi-only actions. When
    // everything is offline, keep a known wireless device selectable.
    return h.active ? lan ? 5 : wifi ? 3 : 4 : wifi ? 2 : lan ? 1 : 0;
  };
  for (const host of hosts) {
    const mac = normalizeMac(host.macAddress);
    if (!mac) continue;
    const prior = result.get(mac);
    if (!prior || priority(host) > priority(prior)) result.set(mac, host);
  }
  return result;
}
