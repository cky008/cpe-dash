import type { TimeRulesState } from "../../access-control.ts";
import { type MacFilterEntry, type TimeRule, type TimeRuleWrite, type WifiFilterWrite, type WifiMacFilterState, normalizeMac } from "../../access-plan.ts";
import { FIREWALL_CAPACITY, type FirewallTable } from "../../access-state.ts";
import { readTableXml, tableFields, leaf } from "./table-xml.ts";
import { huaweiXssDecode } from "./crypto.ts";
import { PreEscapedXmlText, getXmlBlocks, getXmlTag } from "./xml.ts";

/**
 * The messages of HiLink's device access control (docs/dev/protocol.md): the Wi-Fi MAC filter
 * (`GET /api/wlan/multi-macfilter-settings-ex`, `POST .../multi-macfilter-settings`) and the internet
 * time rules (`GET` / `POST /api/timerule/timerule`). Parsing and building only; which of them are
 * read and written, and in which order, is the Huawei driver's (`src/drivers/huawei/access-control.ts`).
 */

export const FIREWALL_FILTER = "/api/security/mac-filter";
export const UI_CONFIG = "/config/webuicfg/config.xml";

/** Only rewrite a list when the entire reply is understood, including inactive entries. */
export function parseFirewallMacFilter(xml: string, config = ""): FirewallTable | null {
  const fields = tableFields(readTableXml(xml), ["policy", "macfilters"]);
  const policy = leaf(fields, "policy");
  const list = fields?.get("macfilters");
  if ((policy !== "1" && policy !== "2") || !list || list.text) return null;
  const maximum = Number(getXmlTag(getXmlBlocks(config, "lanmacfilter")[0] ?? "", "number"));
  const maxEntries = Number.isInteger(maximum) && maximum > 0 ? Math.min(maximum, FIREWALL_CAPACITY) : FIREWALL_CAPACITY;
  if (list.children.length > maxEntries) return null;
  const entries: FirewallTable["entries"] = [];
  for (const child of list.children) {
    if (child.tag !== "macfilter") return null;
    const row = tableFields(child, ["status", "value"]);
    const macAddress = normalizeMac(leaf(row, "value") ?? "");
    const status = leaf(row, "status");
    if (!macAddress || entries.some(e => e.macAddress === macAddress) || (status !== "1" && status !== "0")) return null;
    entries.push({ macAddress, active: status === "1" });
  }
  return { policy: policy === "1" ? "allow" : "deny", entries, maxEntries };
}

export function buildFirewallMacFilterRequest(table: FirewallTable): Record<string, unknown> {
  return {
    policy: table.policy === "allow" ? 1 : 2,
    macfilters: { macfilter: table.entries.map(e => ({ status: e.active ? 1 : 0, value: e.macAddress })) },
  };
}

export const WIFI_FILTER_READ = "/api/wlan/multi-macfilter-settings-ex";
export const WIFI_FILTER_WRITE = "/api/wlan/multi-macfilter-settings";
export const WIFI_FEATURES = "/api/wlan/wifi-feature-switch";
export const TIME_RULES = "/api/timerule/timerule";
/** The router UI's fallback when `wifimaxmacfilternum` is absent. */
const DEFAULT_MAX_WIFI_FILTER_ENTRIES = 10;
const SLOT_RE = /<(WifiMacFilterMac|wifihostname)(\d{1,3})>([^<]*)<\/\1\2>/g;

/** Entries of one `<wifimacwhitelist>` / `<wifimacblacklist>` container and its highest used slot + 1. */
function parseSlots(container: string): { entries: MacFilterEntry[]; slots: number } {
  const macs = new Map<number, string>();
  const names = new Map<number, string>();
  for (const m of container.matchAll(SLOT_RE)) {
    const slot = Number(m[2]);
    const value = m[3] ?? "";
    if (m[1] === "WifiMacFilterMac") macs.set(slot, value);
    else names.set(slot, value);
  }
  const entries: MacFilterEntry[] = [];
  let slots = 0;
  for (const slot of [...macs.keys()].sort((a, b) => a - b)) {
    const macAddress = normalizeMac(macs.get(slot) ?? "");
    if (!macAddress) continue;
    slots = Math.max(slots, slot + 1);
    if (!entries.some((e) => e.macAddress === macAddress)) {
      entries.push({ macAddress, name: huaweiXssDecode(names.get(slot) ?? "") });
    }
  }
  return { entries, slots };
}

/**
 * Parse the Wi-Fi MAC filter (SSID 0, the list the router UI manages and enforces) and its slot
 * usage, so a shorter write can clear the slots it no longer uses.
 */
export function parseWifiMacFilter(exXml: string, featureXml: string): { state: WifiMacFilterState; slots: { allow: number; deny: number } } {
  const ssid0 = getXmlBlocks(exXml, "Ssid").find((block) => (getXmlTag(block, "Index") ?? "").trim() === "0") ?? "";
  const allow = parseSlots(getXmlBlocks(ssid0, "wifimacwhitelist")[0] ?? "");
  const deny = parseSlots(getXmlBlocks(ssid0, "wifimacblacklist")[0] ?? "");
  const max = Number.parseInt(getXmlTag(featureXml, "wifimaxmacfilternum") ?? "", 10);
  return {
    state: {
      enabled: (getXmlTag(exXml, "enable") ?? "") === "1",
      policy: (getXmlTag(exXml, "wifimacfilterstatus") ?? "") === "1" ? "allow" : "deny",
      allowList: allow.entries,
      denyList: deny.entries,
      maxEntries: Number.isFinite(max) && max > 0 ? max : DEFAULT_MAX_WIFI_FILTER_ENTRIES,
    },
    slots: { allow: allow.slots, deny: deny.slots },
  };
}

/** Every replacement must account for the selected list, even if it is currently off.
 * Display reads can skip malformed entries. Dropping one from a write could disconnect a device. */
export function completeWifiList(xml: string, state: WifiMacFilterState, policy = state.policy): boolean {
  const fields = tableFields(readTableXml(xml), ["Ssids", "enable", "wifimacfilterstatus"]);
  const ssids = fields?.get("Ssids");
  if (!ssids || !ssids.children.length || leaf(fields, "enable") !== (state.enabled ? "1" : "0") ||
      leaf(fields, "wifimacfilterstatus") !== (state.policy === "allow" ? "1" : "2")) return false;
  const allow = policy === "allow";
  const lists = [];
  for (const ssid of ssids.children) {
    const row = tableFields(ssid, ["Index", "wifimacwhitelist", "wifimacblacklist"]);
    const index = leaf(row, "Index");
    if (ssid.tag !== "Ssid" || !index || !/^(?:0|[1-9]\d*)$/.test(index)) return false;
    if (index === "0") lists.push(row?.get(allow ? "wifimacwhitelist" : "wifimacblacklist"));
  }
  const list = lists[0];
  if (lists.length !== 1 || !list || list.text) return false;
  const seen = new Set<string>();
  let count = 0;
  for (const entry of list.children) {
    const match = /^(WifiMacFilterMac|wifihostname)(0|[1-9]\d{0,2})$/.exec(entry.tag);
    if (!match || entry.children.length || Number(match[2]) >= state.maxEntries || seen.has(entry.tag)) return false;
    seen.add(entry.tag);
    if (match[1] === "WifiMacFilterMac" && entry.text.trim()) {
      if (!normalizeMac(entry.text)) return false;
      count++;
    }
  }
  const entries = allow ? state.allowList : state.denyList;
  return count === entries.length && entries.every(e => !/[\u0000-\u001f\u007f\ud800-\udfff\ufffe\uffff]/u.test(e.name));
}

/** Missing, damaged and ambiguous reads cannot establish that a device has no time restriction.
 * Only the driver's explicit unsupported response sets knownAbsent. */
export function parseTimeRules(xml: string): TimeRulesState {
  const unreadable: TimeRulesState = { supported: false, maxRules: 0, rules: [] };
  const fields = tableFields(readTableXml(xml), ["TimeRuleMaxNum", "TimeControlRules"]);
  const maximum = leaf(fields, "TimeRuleMaxNum") ?? "";
  const table = fields?.get("TimeControlRules");
  if (!/^[1-9]\d{0,3}$/.test(maximum) || !table || table.text || table.children.length > Number(maximum)) return unreadable;
  const ids = new Set<string>();
  const rules: TimeRule[] = [];
  for (const item of table.children) {
    const row = tableFields(item, ["ID", "Enable", "WeekEnable", "StartTime", "EndTime", "DevicesMACs", "DevicesNames", "TimeMode", "DevicesMAC"]);
    const id = leaf(row, "ID")?.trim();
    const enabled = leaf(row, "Enable");
    const weekMask = leaf(row, "WeekEnable") ?? "";
    const mode = leaf(row, "TimeMode");
    if (row?.has("TimeMode") && mode !== "1" && !(mode === "0" && weekMask === "1111111")) return unreadable;
    const startTime = leaf(row, "StartTime") ?? "";
    const endTime = leaf(row, "EndTime") ?? "";
    const time = /^(?:[01]?\d|2[0-3]):[0-5]\d$/;
    const macs = row?.get("DevicesMACs");
    if (item.tag !== "TimeControlRule" || !id || ids.has(id) || (enabled !== "0" && enabled !== "1") ||
        !/^[01]{7}$/.test(weekMask) || (enabled === "1" && weekMask === "0000000") ||
        !time.test(startTime) || !time.test(endTime) || !macs?.children.length) return unreadable;
    const start = startTime.padStart(5, "0");
    const end = endTime.padStart(5, "0");
    if (enabled === "1" && start === end) return unreadable;
    ids.add(id);
    const names = row?.get("DevicesNames")?.children ?? [];
    const devices: TimeRule["devices"] = [];
    for (const field of macs.children) {
      const macAddress = normalizeMac(field.text);
      if (field.tag !== "DevicesMAC" || !macAddress || devices.some(d => d.macAddress === macAddress)) return unreadable;
      devices.push({ macAddress, name: names[devices.length]?.text.trim() ?? "" });
    }
    // The H168-383 repeats the first MAC outside the container.
    if (row?.has("DevicesMAC") && normalizeMac(leaf(row, "DevicesMAC") ?? "") !== devices[0]?.macAddress) return unreadable;
    rules.push({ id, enabled: enabled === "1", devices, weekMask, startTime: start, endTime: end });
  }
  return { supported: true, maxRules: Number(maximum), rules };
}

/** `POST /api/wlan/multi-macfilter-settings` body: SSID 0, the status, the list, and blanks for slots it frees. */
export function buildWifiMacFilterRequest(write: WifiFilterWrite, usedSlots: number): Record<string, unknown> {
  const ssid: Record<string, unknown> = { WifiMacFilterStatus: write.status, Index: 0 };
  for (let slot = 0; slot < Math.max(write.entries.length, usedSlots); slot++) {
    const entry = write.entries[slot];
    ssid[`WifiMacFilterMac${slot}`] = entry?.macAddress ?? "";
    ssid[`wifihostname${slot}`] = entry ? PreEscapedXmlText.fromHuaweiXss(entry.name) : "";
  }
  return { Ssids: { Ssid: ssid } };
}

/** `POST /api/timerule/timerule` body, field for field as the router UI sends it. */
export function buildTimeRuleRequest(write: TimeRuleWrite): Record<string, unknown> {
  return {
    TimeControlRules: {
      TimeControlRule: {
        Action: write.action,
        Enable: write.enabled ? 1 : 0,
        TimeMode: write.weekMask === "1111111" ? 0 : 1,
        ID: write.id,
        DevicesMACs: { DevicesMAC: write.devices.map((d) => d.macAddress) },
        DevicesNames: { DevicesName: write.devices.map((d) => PreEscapedXmlText.fromHuaweiXss(d.name)) },
        WeekEnable: write.weekMask,
        StartTime: write.startTime,
        EndTime: write.endTime,
      },
    },
  };
}
