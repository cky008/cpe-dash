import { accessHosts, routerLabel } from "../../../src/access-state.ts";
import { type AccessGuard, type ProtectedDevice, normalizeMac } from "../../../src/access-plan.ts";
import type { AccessGuardInfo, TerminalHostEntry, TimeRule } from "../../../src/api-contract.ts";
import type { Locale } from "./i18n.ts";

/** Formatting and grouping for the access-control panel (no DOM; covered by the web core tests). */

/** `00:00` … `23:45`: the router UI only offers quarter hours. */
export const QUARTER_TIMES: ReadonlyArray<string> = Array.from({ length: 96 }, (_, i) => {
  const minutes = i * 15;
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
});

const DAY_NAMES: Readonly<Record<Locale, ReadonlyArray<string>>> = {
  "zh-CN": ["周一", "周二", "周三", "周四", "周五", "周六", "周日"],
  en: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
};

export function dayNames(locale: Locale): ReadonlyArray<string> {
  return DAY_NAMES[locale];
}

/** `1111111` → every day, `1111100` → weekdays, `0000011` → weekends, else the listed days. */
export function formatWeekMask(mask: string, locale: Locale): string {
  const zh = locale === "zh-CN";
  if (mask === "1111111") return zh ? "每天" : "Every day";
  if (mask === "1111100") return zh ? "周一至周五" : "Mon–Fri";
  if (mask === "0000011") return zh ? "周末" : "Weekends";
  const names = DAY_NAMES[locale].filter((_, i) => mask[i] === "1");
  return names.join(zh ? "、" : ", ");
}

// Both editors create new router windows. Offer the same eligible devices
// and check every duplicate row for the local administrator.
export function scheduleTargets(rows: readonly TerminalHostEntry[], guard: AccessGuardInfo | null): Map<string, TerminalHostEntry> {
  if (!guard) return new Map();
  const choices = accessHosts(rows);
  for (const address of [guard.daemonHostMac, guard.requesterMac]) if (address) choices.delete(normalizeMac(address) ?? "");
  for (const host of rows) if (host.isLocalDevice) choices.delete(normalizeMac(host.macAddress) ?? "");
  return choices;
}

export function sameScheduleTarget(selected?: TerminalHostEntry, latest?: TerminalHostEntry): boolean {
  if (!selected || !latest) return false;
  const mac = normalizeMac(selected.macAddress);
  return !!mac && mac === normalizeMac(latest.macAddress) &&
    selected.displayName === latest.displayName && routerLabel(selected) === routerLabel(latest);
}

/** An end at or before the start means the window runs past midnight. */
export function isOvernight(start: string, end: string): boolean {
  return end <= start;
}

/** Rules per device MAC, earliest window first. */
export function rulesByDevice(rules: ReadonlyArray<TimeRule>): Map<string, TimeRule[]> {
  const groups = new Map<string, TimeRule[]>();
  for (const rule of rules) {
    const mac = normalizeMac(rule.devices[0]?.macAddress ?? "") ?? rule.devices[0]?.macAddress ?? "";
    groups.set(mac, [...(groups.get(mac) ?? []), rule]);
  }
  for (const list of groups.values()) list.sort((a, b) => a.startTime.localeCompare(b.startTime));
  return groups;
}

function isWifiHost(host: TerminalHostEntry): boolean {
  return host.medium.startsWith("WIFI");
}

/**
 * How a device reaches the router, as far as the Wi-Fi list is concerned. `mesh-wifi`: a Wi-Fi
 * device the router reports behind one of its LAN ports (`Layer2Interface` `LAN1`…): it is on the
 * Wi-Fi of a Mesh node plugged in there (an H168-383 HAR, 2026-12-20). Whether the router's Wi-Fi
 * list reaches such a device depends on the node. Checked once on an H168-383 (2026-12-22): the device
 * dropped off, and once removed from the list came back on the main router. No other node or model yet.
 */
export type HostLink = "wired" | "wifi" | "mesh-wifi" | "unknown";

export function hostLink(host: TerminalHostEntry): HostLink {
  if (host.medium.startsWith("LAN")) return "wired";
  if (!isWifiHost(host)) return "unknown";
  return /^lan\d*$/i.test(host.layer2Interface) ? "mesh-wifi" : "wifi";
}

/** The devices "Choose from connected devices" offers for the Wi-Fi list: Wi-Fi devices not on it yet. */
export function wifiListCandidates(hosts: ReadonlyArray<TerminalHostEntry>, listed: ReadonlyArray<string>): TerminalHostEntry[] {
  const onList = new Set(listed.map((mac) => normalizeMac(mac) ?? mac));
  return [...accessHosts(hosts).values()].filter((x) => {
    const link = hostLink(x);
    return (link === "wifi" || link === "mesh-wifi") && !onList.has(normalizeMac(x.macAddress) ?? x.macAddress);
  });
}

/**
 * What to say next to a MAC on (or going onto) the Wi-Fi list: `wired`, the list has no effect on
 * it; `mesh`, it may not reach it; `null`, nothing (a Wi-Fi device, or a MAC no known device has).
 */
export function wifiListNote(hosts: ReadonlyArray<TerminalHostEntry>, mac: string): "wired" | "mesh" | null {
  const wanted = normalizeMac(mac);
  if (!wanted) return null;
  const host = accessHosts(hosts).get(wanted);
  const link = host ? hostLink(host) : null;
  return link === "wired" ? "wired" : link === "mesh-wifi" ? "mesh" : null;
}

/** The guard the planner previews with: the daemon's view of protected devices, Wi-Fi flags from the topology. */
export function previewGuard(info: AccessGuardInfo | null, hosts: ReadonlyArray<TerminalHostEntry>): AccessGuard {
  const protectedDevices: ProtectedDevice[] = [];
  const add = (mac: string | null, reason: ProtectedDevice["reason"]): void => {
    const macAddress = mac ? normalizeMac(mac) : null;
    if (!macAddress || protectedDevices.some((d) => d.macAddress === macAddress)) return;
    const wireless = hosts.some(h => !h.medium.startsWith("LAN_") && normalizeMac(h.macAddress) === macAddress);
    protectedDevices.push({ macAddress, reason, wireless });
  };
  add(info?.daemonHostMac ?? null, "daemon-host");
  add(info?.requesterMac ?? null, "requester");
  const onlineWifiMacs = hosts
    .filter((h) => h.active && isWifiHost(h))
    .map((h) => normalizeMac(h.macAddress))
    .filter((mac): mac is string => mac !== null);
  return { protectedDevices, onlineWifiMacs };
}
