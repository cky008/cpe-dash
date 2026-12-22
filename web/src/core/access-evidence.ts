import { type FirewallTable, accessHosts, firewallDenies, isDeviceBlocked, normalizeMac } from "../../../src/access-state.ts";
import type { AccessLayer, AccessTiming } from "../../../src/access-schedule.ts";
import type { AccessControlSnapshot, TerminalHostEntry, TerminalTopologySnapshot } from "../../../src/api-contract.ts";
import { hostLink } from "./access-view.ts";

/**
 * What an access change did, kept as separate facts: the list the router read back, whether this one
 * device is in the list of online devices, and where it is attached. All of it comes from readings the
 * console already has. The number of devices online, or the internet on the machine running the console,
 * says nothing about one device, so neither is used here (no DOM; covered by the web core tests).
 */

/**
 * `router`: the row names one of the router's own SSIDs. `node`: a Wi-Fi device behind a LAN port, so on
 * some Mesh node. FengSui does not keep which node. No sample shows what the router reports behind a node
 * linked over Wi-Fi: it may be an SSID too, so `router` twice does not prove that a device never moved.
 */
export type WifiPlace = "router" | "node";

export interface DeviceSample {
  /** `waiting`: the latest list is older than the change. `unread`: the list cannot tell. */
  state: "online" | "offline" | "waiting" | "unread";
  /** When the router was last read successfully, on the daemon's clock. */
  atMs: number | null;
  place: WifiPlace | null;
  /** The speed of the link, never of the traffic on it. */
  rateMbps: number | null;
}

/** Only an interface the router names places a device. A bare Wi-Fi row does not. */
export function wifiPlace(host: TerminalHostEntry): WifiPlace | null {
  const link = hostLink(host);
  if (link === "mesh-wifi") return "node";
  return link === "wifi" && /^(?:ssid|wlan)\d*$/i.test(host.layer2Interface) ? "router" : null;
}

/** One device in the latest device list. `sinceMs` is a change that an older list cannot reflect. */
export function deviceSample(topology: TerminalTopologySnapshot | null, macAddress: string, sinceMs = 0): DeviceSample {
  const none = { place: null, rateMbps: null };
  const mac = normalizeMac(macAddress);
  // A DHCP lease does not say that its device is there
  if (!topology || !mac || topology.source === "dhcp-leases") return { state: "unread", atMs: null, ...none };
  const atMs = topology.capturedAtMs;
  if (atMs <= sinceMs) return { state: "waiting", atMs, ...none };
  const host = accessHosts(topology.hosts).get(mac);
  // The Wi-Fi-only list proves nothing about a device it does not hold: it may be wired
  if (host?.ambiguousMac || (!host && topology.source === "wlan/host-list")) return { state: "unread", atMs, ...none };
  if (!host?.active) return { state: "offline", atMs, ...none };
  return { state: "online", atMs, place: wifiPlace(host), rateMbps: host.negotiatedRateMbps };
}

/**
 * Whether a device that is back is where it was. Two different nodes look the same here, so a device
 * that was and is on a node stays `check`, as does any side that was not seen.
 */
export function placeReturn(before: WifiPlace | null, after: WifiPlace | null): "changed" | "check" {
  return before && after && before !== after ? "changed" : "check";
}

export type AccessPart = AccessLayer | "timeRules";

/**
 * When one part was last read from the router; `null`: it has no usable reading now. After a write,
 * `capturedAtMs` marks the change, so it stands for every part only where the parts carry no times.
 */
export function partReadAt(snapshot: AccessControlSnapshot | null, part: AccessPart): number | null {
  if (!snapshot) return null;
  const { wifiUnavailable, firewallMacFilter, timeRules, readAtMs, capturedAtMs } = snapshot;
  if (part === "wifi" ? wifiUnavailable : part === "firewall" ? !firewallMacFilter : !timeRules.supported && !timeRules.knownAbsent) return null;
  return readAtMs ? readAtMs[part] ?? null : capturedAtMs;
}

/** Whether a list restricts this device, going by its entries alone. `null` when that list was not read. */
export function listRestricts(snapshot: AccessControlSnapshot | null, layer: AccessLayer, macAddress: string): boolean | null {
  if (!snapshot || partReadAt(snapshot, layer) === null) return null;
  if (layer === "wifi") return isDeviceBlocked(snapshot.wifiMacFilter, macAddress);
  return snapshot.firewallMacFilter ? firewallDenies(snapshot.firewallMacFilter, macAddress) : null;
}

/** Whether the planned firewall list restricts a device that the present one lets through. */
export function restrictsMore(now: FirewallTable, next: FirewallTable): boolean {
  // An allow list also restricts every device it does not name
  if (next.policy === "allow" && now.policy === "deny") return true;
  return [...now.entries, ...next.entries].some(({ macAddress }) => firewallDenies(next, macAddress) && !firewallDenies(now, macAddress));
}

/** The time a running plan cannot have acted before. A weekly plan does not say when it last acted. */
export function planSince(job: { createdAt: number; timing: AccessTiming }): number | null {
  return "minutes" in job.timing ? job.createdAt : null;
}

/** Tells whether each router seen is another one than the last, through the gaps where none is known. */
export function routerWatch(first: string | undefined): (next: string | undefined) => boolean {
  let last = first;
  return next => {
    const other = !!next && !!last && next !== last;
    if (next) last = next;
    return other;
  };
}

export interface ListChange {
  layer: AccessLayer;
  macAddress: string;
  restricted: boolean;
  /** The daemon's time of the read-back, comparable with the device list's. */
  atMs: number;
  before: WifiPlace | null;
}

const MAX_CHANGES = 5;

/** The changes made on this page, for as long as it stays open. Nothing is saved or sent. */
export class AccessTrail {
  #router: string | undefined;
  #changes: ListChange[] = [];
  readonly #places = new Map<string, WifiPlace>();

  /** Another router, or the same one no longer recognized: what was seen before cannot be compared. */
  #follow(router: string | undefined): boolean {
    if (!router) return false;
    if (router !== this.#router) {
      this.#router = router;
      this.#changes = [];
      this.#places.clear();
    }
    return true;
  }

  /** Before a change is sent, remember where the device is. An offline one keeps its last place. */
  saw(topology: TerminalTopologySnapshot | null, macAddress: string): void {
    const mac = normalizeMac(macAddress);
    if (!mac || !this.#follow(topology?.routerRevision)) return;
    const { state, place } = deviceSample(topology, mac);
    if (place) this.#places.set(mac, place);
    else if (state === "online") this.#places.delete(mac);
  }

  place(router: string | undefined, macAddress: string): WifiPlace | null {
    return router && router === this.#router ? this.#places.get(normalizeMac(macAddress) ?? "") ?? null : null;
  }

  /** After a verified write: what the list the router read back says about each device it named. */
  changed(snapshot: AccessControlSnapshot | null, layer: AccessLayer, macAddresses: readonly string[]): void {
    if (!snapshot || !this.#follow(snapshot.routerRevision)) return;
    for (const address of macAddresses) {
      const mac = normalizeMac(address);
      const restricted = mac ? listRestricts(snapshot, layer, mac) : null;
      const atMs = partReadAt(snapshot, layer);
      if (!mac || restricted === null || atMs === null) continue;
      this.#changes = [
        { layer, macAddress: mac, restricted, atMs, before: this.#places.get(mac) ?? null },
        ...this.#changes.filter(c => c.layer !== layer || c.macAddress !== mac),
      ].slice(0, MAX_CHANGES);
    }
  }

  recent(router: string | undefined): readonly ListChange[] {
    return router && router === this.#router ? this.#changes : [];
  }
}

export const accessTrail = new AccessTrail();
