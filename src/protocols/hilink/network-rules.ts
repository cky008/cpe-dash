import { ALL_PORTS, type DomainRule, readDomainRule, type IpRule, type ListMode, MAX_RULES, invalidRule, readIpRule } from "../../network-rules.ts";
import { type TableNode, leaf, readTableXml, tableFields } from "./table-xml.ts";
import { getXmlTag } from "./xml.ts";

export const SECURITY_FEATURES = "/api/security/feature-switch";
export const SECURITY_CONFIG = "/config/webuicfg/config.xml";
export const IP_FILTERS = { deny: "/api/security/lan-ip-filter", allow: "/api/security/white-lan-ip-filter" };
export const DOMAIN_FILTERS = { deny: "/api/security/url-filter", allow: "/api/security/white-url-filter" };

/** A missing opt-in flag hides that option. Ignore unrelated firmware flags, never ambiguous switches. */
export function securityOptions(xml: string, config: string) {
  const response = readTableXml(xml);
  if (!response) invalidRule("Cannot read the security menu");
  const number = (tag: string, max = 1): number => {
    const matches = response.children.filter(c => c.tag === tag);
    const field = matches[0];
    if (!field) return 0;
    if (matches.length !== 1 || field.children.length || !/^\d$/.test(field.text) || +field.text > max) invalidRule("Unknown security option");
    return +field.text;
  };
  const limit = (section: string, key = "number", fallback = 16, max = MAX_RULES) => {
    const text = getXmlTag(getXmlTag(config, section) ?? "", key) ?? "";
    return /^[1-9]\d{0,2}$/.test(text) ? Math.min(+text, max) : fallback;
  };
  const options = number("ipflt_anyone_para_enable", 3);
  return {
    portForward: { limit: limit("virtualserver") },
    domainFilter: {
      allow: !!number("url_whitelist_display"), limit: limit("urlfilter"), fuzzyAllow: !!number("url_trustlist_fuzz_match_enable"),
      perDevice: { deny: !!number("url_devmac_enable"), allow: !!number("url_trustlist_devmac_enable") },
      perRule: limit("urlfilter", "device_number", 16, 16), total: limit("urlfilter", "max_device_number", 64, 64),
    },
    ipFilter: {
      allow: !!number("whitelist_display"), ipv6: !!number("ipv6_enable"),
      oneSide: !!(options & 1), ranges: !!(options & 2), limit: limit("lanipfilter"),
    },
  };
}

export function parseFilterTable<T>(
  xml: string, mode: ListMode, container: string, row: string, read: (node: TableNode) => T, key: (entry: T) => string,
): { rules: T[]; mode: ListMode } | null {
  const fields = tableFields(readTableXml(xml), mode === "allow" ? [container, "currentmode"] : [container]);
  const list = fields?.get(container);
  const selected = mode === "allow" ? leaf(fields, "currentmode") : "0";
  if (!list || list.text || list.children.length > MAX_RULES || (selected !== "0" && selected !== "1") ||
      list.children.some(item => item.tag !== row)) return null;
  try {
    const rules = list.children.map(read);
    if (new Set(rules.map(key)).size !== rules.length) return null;
    return { mode: selected === "1" ? "allow" : "deny", rules };
  } catch { return null; }
}

const protocols = { both: "0", icmp: "1", tcp: "6", udp: "17" };
const ipTags = ["Protocol", "Status", "LanStartAddress", "LanEndAddress", "LanStartPort", "LanEndPort",
  "WanStartAddress", "WanEndAddress", "WanStartPort", "WanEndPort", "SrcStartIPMask", "DestStartIPMask",
  "SrcPreFix", "DestPreFix", "Policy", "Flag", "LanMacAddress"].map(field => "LanIPFilter" + field);
ipTags.push("ID");

function parseIpRow(node: TableNode, mode: ListMode): IpRule {
  const fields = tableFields(node, ipTags);
  if (!fields || node.children.some(c => c.children.length)) invalidRule("Unknown IP filter fields");
  const get = (name: string, fallback?: string) =>
    leaf(fields, "LanIPFilter" + name) ?? fallback ?? invalidRule("Missing IP filter field");
  const status = get("Status");
  const flag = get("Flag");
  if (!/^[01]$/.test(status) || !/^[01]$/.test(flag) || get("Policy") !== (mode === "deny" ? "1" : "0")) invalidRule("Invalid IP filter switches");
  const address = (side: string, key: string): string => {
    const start = get(side + "StartAddress");
    const end = get(side + "EndAddress", "");
    const mask = get(key + "StartIPMask", "0") || "0";
    const prefix = get(key + "PreFix", "0") || "0";
    if (flag === "1") {
      if (end || mask !== "0") invalidRule("Unknown IPv6 range");
      if ((!start || start === "::") && prefix === "128") return "";
      if (!start.includes(":")) invalidRule("Expected IPv6");
      return start + "/" + prefix;
    }
    if (prefix !== "0" || !/^[0-3]$/.test(mask) || start.includes(":")) invalidRule("Invalid IPv4 mask");
    if (mask !== "0") {
      const suffix = ".0".repeat(+mask);
      if (end || !start.endsWith(suffix)) invalidRule("Invalid IPv4 wildcard");
      return start.slice(0, -suffix.length) + ".*".repeat(+mask);
    }
    if (end) return start + "-" + end;
    return start === "0.0.0.0" ? "" : start;
  };
  const ports = (side: string) => {
    const first = get(side + "StartPort");
    const last = get(side + "EndPort");
    return first === last ? (first === "0" ? "" : first) : first + "-" + last;
  };
  return readIpRule({
    enabled: status === "1", protocol: Object.keys(protocols).find(key => protocols[key as keyof typeof protocols] === get("Protocol")),
    lan: address("Lan", "Src"), wan: address("Wan", "Dest"), lanPorts: ports("Lan"), wanPorts: ports("Wan"), macAddress: get("LanMacAddress", ""),
  });
}

export function parseIpRules(xml: string, mode: ListMode) {
  return parseFilterTable(xml, mode, "IPFilters", "IPFilter", node => parseIpRow(node, mode), r => JSON.stringify({ ...r, enabled: true }));
}

export function buildIpRules(mode: ListMode, rows: IpRule[]) {
  return { IPFilters: { IPFilter: rows.map(r => {
    const v6 = (r.lan || r.wan).includes(":");
    const split = (ip: string, ports: string) => {
      const [address, prefix = v6 ? "128" : "0"] = ip.split("/");
      const [first, end = ""] = (address || (v6 ? "::" : "0.0.0.0")).split("-");
      // The router refuses blank ports (9003). Its own page sends the whole range for "any port"
      const [from, to = from] = (ports || ALL_PORTS).split("-");
      return { start: first!.replaceAll("*", "0"), end, from, to, mask: first!.split("*").length - 1, prefix };
    };
    const a = split(r.lan, r.lanPorts);
    const b = split(r.wan, r.wanPorts);
    return {
      LanIPFilterProtocol: protocols[r.protocol], LanIPFilterStatus: Number(r.enabled),
      LanIPFilterLanStartAddress: a.start, LanIPFilterLanEndAddress: a.end,
      LanIPFilterLanStartPort: a.from, LanIPFilterLanEndPort: a.to,
      LanIPFilterWanStartAddress: b.start, LanIPFilterWanEndAddress: b.end,
      LanIPFilterWanStartPort: b.from, LanIPFilterWanEndPort: b.to,
      LanIPFilterSrcStartIPMask: a.mask, LanIPFilterDestStartIPMask: b.mask,
      LanIPFilterSrcPreFix: a.prefix, LanIPFilterDestPreFix: b.prefix,
      LanIPFilterPolicy: mode === "deny" ? 1 : 0, LanIPFilterFlag: Number(v6), LanIPFilterLanMacAddress: r.macAddress,
    };
  }) } };
}

export function parseDomainRules(xml: string, mode: ListMode, scoped: boolean) {
  return parseFilterTable(xml, mode, "urlfilters", "urlfilter", node => {
    // The router numbers its rows (`ID`). It is read past and never sent
    const fields = tableFields(node, ["value", "status", "devicemacs", "ID"]);
    const state = leaf(fields, "status");
    if (!fields || fields.get("ID")?.children.length || (state !== "0" && state !== "1")) invalidRule("Unexpected domain rule");
    const devices = fields.get("devicemacs");
    if (devices && (!scoped || devices.text || devices.children.some(d => d.tag !== "devicemac" || d.children.length))) {
      invalidRule("Unexpected device list");
    }
    return readDomainRule({ enabled: state === "1", domain: leaf(fields, "value"), macAddresses: devices?.children.map(d => d.text) ?? [] });
  }, row => row.domain);
}

export function buildDomainRules(rules: DomainRule[], scoped: boolean) {
  return { urlfilters: { urlfilter: rules.map(row => {
    if (!scoped && row.macAddresses.length) invalidRule("This domain list cannot target individual devices");
    // No devices chosen: no `devicemacs`, as the H168-383's own page sends it and the router keeps it
    return { value: row.domain, status: row.enabled ? "1" : "0", ...(row.macAddresses.length ? { devicemacs: { devicemac: row.macAddresses } } : {}) };
  }) } };
}
