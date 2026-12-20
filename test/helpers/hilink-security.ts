import { getXmlBlocks, getXmlTag } from "../../src/protocols/hilink/xml.ts";

/** Stateful lab firmware. No writes here are implemented by calling a production planner or parser. */
export class LanRouter {
  flags = "<whitelist_display>1</whitelist_display><ipv6_enable>1</ipv6_enable><ipflt_anyone_para_enable>3</ipflt_anyone_para_enable>";
  ip = { deny: "", allow: "", mode: 0 };

  get(path: string): string | undefined {
    const data = this.read(path);
    if (data !== undefined) return "<response>" + data + "</response>";
    return undefined;
  }

  private read(path: string): string | undefined {
    const { ip } = this;
    switch (path) {
      case "/api/security/feature-switch": return this.flags;
      case "/api/security/lan-ip-filter": return `<IPFilters>${ip.deny}</IPFilters>`;
      case "/api/security/white-lan-ip-filter": return `<currentmode>${ip.mode}</currentmode><IPFilters>${ip.allow}</IPFilters>`;
    }
  }

  post(path: string, xml: string): boolean | undefined {
    if (path === "/api/security/lan-ip-filter" || path === "/api/security/white-lan-ip-filter") {
      const allow = path.includes("white-");
      const rows = getXmlBlocks(xml, "IPFilter");
      if (rows.length > 32 || !xml.includes("<IPFilters>") || xml.includes("<currentmode>") || rows.some(row =>
        getXmlTag(row, "LanIPFilterPolicy") !== (allow ? "0" : "1") || !/^[01]$/.test(getXmlTag(row, "LanIPFilterFlag") ?? "") ||
        !/^(?:0|1|6|17)$/.test(getXmlTag(row, "LanIPFilterProtocol") ?? "") || !/^[01]$/.test(getXmlTag(row, "LanIPFilterStatus") ?? ""))) return false;
      this.ip[allow ? "allow" : "deny"] = rows.map((row, i) => `<IPFilter><ID>${i + 1}</ID>${row}</IPFilter>`).join("");
      this.ip.mode = Number(allow);
      return true;
    }
    return undefined;
  }
}
