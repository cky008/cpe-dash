import { getXmlBlocks, getXmlTag } from "../../src/protocols/hilink/xml.ts";

/** Stateful lab firmware. No writes here are implemented by calling a production planner or parser. */
export class LanRouter {
  flags = "<upnp_portmapping_display>1</upnp_portmapping_display><whitelist_display>1</whitelist_display><ipv6_enable>1</ipv6_enable><ipflt_anyone_para_enable>3</ipflt_anyone_para_enable>" +
    "<url_whitelist_display>1</url_whitelist_display><url_devmac_enable>1</url_devmac_enable><url_trustlist_devmac_enable>1</url_trustlist_devmac_enable>";
  sip = { enabled: "1", port: "5060" };
  forwards = "";
  domains = { deny: "", allow: "", mode: 0 };
  ip = { deny: "", allow: "", mode: 0 };
  /**
   * The lists the router refuses to show (`100002`) while the firewall or their own switch is off. The real
   * H168-383 does this for its domain lists; nobody has checked its IP lists. Off by default: a router that
   * shows its dormant lists is what most tests, and the demo, edit them on.
   */
  hidesDormant: ReadonlyArray<"domains" | "ip"> = [];

  /** The real H168-383 reads its IP rows back without end addresses and prefixes. Off by default: they come back as sent. */
  bareIpRows = false;

  hidden(path: string, firewall: { main: number; ipFilter: number; urlFilter: number }): boolean {
    const list = /^\/api\/security\/(?:white-)?url-filter$/.test(path) ? "domains" : /^\/api\/security\/(?:white-)?lan-ip-filter$/.test(path) ? "ip" : null;
    return list !== null && this.hidesDormant.includes(list) && !(firewall.main && (list === "ip" ? firewall.ipFilter : firewall.urlFilter));
  }

  get(path: string): string | undefined {
    if (path === "/config/global/config.xml") return "<config><systemlog_enabled>1</systemlog_enabled>" +
      "<advanceset><security><lanipfilter>lanipfilter</lanipfilter><macfilter>macfilter</macfilter><virtualserver>virtualserver</virtualserver>" +
      "<sipalgsettings>sipalgsettings</sipalgsettings><upnp>upnp</upnp><urlfilter>urlfilter</urlfilter></security></advanceset></config>";
    const data = this.read(path);
    if (data !== undefined) return "<response>" + data + "</response>";
    return undefined;
  }

  private read(path: string): string | undefined {
    const { ip } = this;
    switch (path) {
      case "/api/security/sip": return "<SipPort>" + this.sip.port + "</SipPort><SipStatus>" + this.sip.enabled + "</SipStatus>";
      case "/api/lan/switch-ipmode": return "<switchmode>2</switchmode><ipmode>3</ipmode>";
      case "/api/cradle/status-info": return "<connectstatus>902</connectstatus>";
      case "/api/log/loginfo": return "<DisplayType>1</DisplayType><DisplayLevel>notice</DisplayLevel>" +
        "<LogContent>Lab entry &lt;em&gt;example&lt;/em&gt;\\nStation 192.0.2.17\\n</LogContent>";
      case "/api/security/feature-switch": return this.flags;
      case "/api/ntwk/lan_upnp_portmapping": return "<upnpportmappings><upnpportmapping><internalclient>192.168.8.21</internalclient>" +
        "<protocol>TCP</protocol><externalport>9443</externalport><internalport>443</internalport><portmappingdesc>Lab player</portmappingdesc></upnpportmapping></upnpportmappings>";
      case "/api/security/virtual-servers": return "<Servers>" + this.forwards + "</Servers><virtualserverexcludeports><excludeport>" +
        "<virtual_server_special_ports>8123, 8125</virtual_server_special_ports><virtual_server_special_portintervals>9910-9915</virtual_server_special_portintervals>" +
        "</excludeport></virtualserverexcludeports>";
      case "/api/security/url-filter": return "<urlfilters>" + this.domains.deny + "</urlfilters>";
      case "/api/security/white-url-filter": return "<currentmode>" + this.domains.mode + "</currentmode><urlfilters>" + this.domains.allow + "</urlfilters>";
      case "/api/security/lan-ip-filter": return `<IPFilters>${ip.deny}</IPFilters>`;
      case "/api/security/white-lan-ip-filter": return `<currentmode>${ip.mode}</currentmode><IPFilters>${ip.allow}</IPFilters>`;
    }
  }

  /** Taken or not; a string is the error code the real router answered. */
  post(path: string, xml: string): boolean | string | undefined {
    if (path === "/api/security/sip") {
      const enabled = getXmlTag(xml, "SipStatus");
      const port = getXmlTag(xml, "SipPort");
      if (!enabled || !/^[01]$/.test(enabled) || !port || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return false;
      this.sip = { enabled, port };
      return true;
    }
    if (path === "/api/security/virtual-servers") {
      const next = getXmlBlocks(xml, "Server");
      const check = getXmlTag(xml, "virtual_server_check_upnp");
      const adding = next.some(row => !this.forwards.includes(row));
      if ((adding && check !== "1") || check === "0" || next.length > 32 || !xml.includes("<Servers>") ||
          next.some(row => !getXmlTag(row, "VirtualServerIPName") || !getXmlTag(row, "VirtualServerLanPort") ||
            !getXmlTag(row, "VirtualServerWanPort") || !/^(?:0|6|17)$/.test(getXmlTag(row, "VirtualServerProtocol") ?? ""))) return false;
      this.forwards = next.map(row => "<Server>" + row + "</Server>").join("");
      return true;
    }
    if (path === "/api/security/url-filter" || path === "/api/security/white-url-filter") {
      const allow = path.includes("white-");
      const rows = getXmlBlocks(xml, "urlfilter");
      if (rows.length > 32 || !xml.includes("<urlfilters>") || xml.includes("<currentmode>") || rows.some(row =>
        !getXmlTag(row, "value") || !/^[01]$/.test(getXmlTag(row, "status") ?? "") || getXmlBlocks(row, "devicemac").length > 16)) return false;
      this.domains[allow ? "allow" : "deny"] = rows.map((row, i) =>
        // The H168-383 numbers each row, puts the domain last and keeps no `devicemacs` for a rule without devices
        "<urlfilter>" + row.replace(/<value>.*?<\/value>/s, "").replace(/<devicemacs>\s*<\/devicemacs>|<devicemacs\/>/, "") + "<ID>" + (i + 1) + "</ID><value>" + getXmlTag(row, "value") + "</value></urlfilter>").join("");
      this.domains.mode = Number(allow);
      return true;
    }
    if (path === "/api/security/lan-ip-filter" || path === "/api/security/white-lan-ip-filter") {
      const allow = path.includes("white-");
      const rows = getXmlBlocks(xml, "IPFilter");
      if (rows.length > 32 || !xml.includes("<IPFilters>") || xml.includes("<currentmode>") || rows.some(row =>
        getXmlTag(row, "LanIPFilterPolicy") !== (allow ? "0" : "1") || !/^[01]$/.test(getXmlTag(row, "LanIPFilterFlag") ?? "") ||
        !/^(?:0|1|6|17)$/.test(getXmlTag(row, "LanIPFilterProtocol") ?? "") || !/^[01]$/.test(getXmlTag(row, "LanIPFilterStatus") ?? ""))) return false;
      // The H168-383 refuses a blank port (firmware 4.4.0.1); "any port" is 1 to 65535
      if (rows.some(row => ["LanStart", "LanEnd", "WanStart", "WanEnd"].some(end => !getXmlTag(row, "LanIPFilter" + end + "Port")))) return "9003";
      this.ip[allow ? "allow" : "deny"] = rows.map((row, i) => `<IPFilter><ID>${i + 1}</ID>${this.bareIpRows ? row.replace(/<(LanIPFilter(?:LanEndAddress|WanEndAddress|SrcPreFix|DestPreFix))>[^<]*<\/\1>/g, "") : row}</IPFilter>`).join("");
      this.ip.mode = Number(allow);
      return true;
    }
    return undefined;
  }
}
