import { type Forward, MAX_RULES, invalidRule, readForwards, readPorts } from "../../network-rules.ts";
import { type TableNode, leaf, readTableXml, tableFields } from "./table-xml.ts";

export const VIRTUAL_SERVERS = "/api/security/virtual-servers";

const fields = ["IPName", "Status", "RemoteIP", "WanPort", "WanEndPort", "LanPort", "LanEndPort",
  "IPAddress", "MacAddress", "Protocol"].map(key => "VirtualServer" + key);

function decode(row: TableNode) {
  const record = tableFields(row, fields);
  if (row.tag !== "Server" || !record) invalidRule("Unknown virtual server fields");
  const get = (key: string) => leaf(record, "VirtualServer" + key) ?? invalidRule("Missing virtual server field");
  const ports = (key: string) => get(key + "Port") + "-" + get(key + "EndPort");
  const status = get("Status");
  if (status !== "1" && status !== "0") invalidRule("Unknown virtual server status");
  const protocol = get("Protocol");
  return {
    protocol: protocol === "0" ? "both" : protocol === "6" ? "tcp" : protocol === "17" ? "udp" : null,
    name: get("IPName"), enabled: status === "1", remote: get("RemoteIP"), wanPorts: ports("Wan"), lanPorts: ports("Lan"),
    lan: get("IPAddress"), macAddress: get("MacAddress"),
  };
}

function exclusions(node: TableNode): string[] {
  const block = tableFields(node, ["excludeport"])?.get("excludeport");
  const tags = ["virtual_server_special_ports", "virtual_server_special_portintervals"];
  const record = block && tableFields(block, tags);
  const result: string[] = [];
  for (const tag of tags) {
    const raw = record ? leaf(record, tag) : undefined;
    if (raw === undefined || raw.length > 4096) invalidRule("Cannot check reserved ports");
    if (!raw.trim()) continue;
    for (const field of raw.split(",")) {
      const ports = readPorts(field.trim());
      if (!ports) invalidRule("Empty port in the reserved list");
      result.push(ports);
    }
  }
  return result;
}

export function parseForwards(xml: string): { rules: Forward[]; excluded: string[] | null } | null {
  const table = tableFields(readTableXml(xml), ["Servers", "virtualserverexcludeports"]);
  const servers = table?.get("Servers");
  const reserved = table?.get("virtualserverexcludeports");
  if (!servers || servers.text || servers.children.length > MAX_RULES) return null;
  try {
    return { rules: readForwards(servers.children.map(decode)), excluded: reserved ? exclusions(reserved) : null };
  } catch { return null; }
}

export function buildForwards(rows: Forward[], checkUpnp: boolean) {
  const Server = rows.map(r => {
    const [wan, wanEnd = wan] = r.wanPorts.split("-");
    const [lan, lanEnd = lan] = r.lanPorts.split("-");
    return {
      VirtualServerIPName: r.name, VirtualServerStatus: Number(r.enabled), VirtualServerRemoteIP: r.remote,
      VirtualServerWanPort: wan, VirtualServerWanEndPort: wanEnd, VirtualServerLanPort: lan, VirtualServerLanEndPort: lanEnd,
      VirtualServerIPAddress: r.lan, VirtualServerMacAddress: r.macAddress, VirtualServerProtocol: { both: 0, tcp: 6, udp: 17 }[r.protocol],
    };
  });
  // Only deletion uses the shorter form. Never send 0, which overrides a reported UPnP conflict.
  return { ...(checkUpnp ? { virtual_server_check_upnp: 1 } : {}), Servers: { Server } };
}
