import { DASH } from "../core/format.ts";
import { displayValue } from "../core/privacy.ts";
import type { AppContext } from "./context.ts";
import { byId, h, mount } from "./dom.ts";
import { revealButton, sensitive } from "./sensitive.ts";
import { cardHead, kv } from "./widgets.ts";

/**
 * Device identity (IMEI / IMSI / own number) and network identity (WAN IPv4 / IPv6, DNS, MAC),
 * masked by default with a per-card reveal button. The daemon sends the web console plain values
 * (REDACT_SENSITIVE_IN_API covers only Bearer API and MCP clients), so revealing always works.
 */
export function mountIdentityCards(ctx: AppContext): void {
  const identityRoot = byId("identityCard");
  const networkRoot = byId("networkCard");

  const render = (): void => {
    const device = ctx.store.state.telemetry?.device;
    mount(
      identityRoot,
      cardHead(ctx.t("id.title"), revealButton(ctx, "identity")),
      h(
        "div",
        { class: "fs-card-body" },
        kv(ctx.t("id.model"), device?.marketingName || device?.deviceName || DASH, "text-right"),
        kv(ctx.t("id.firmware"), device?.softwareVersion || DASH),
        kv(ctx.t("id.imei"), sensitive(ctx, "imei", device?.imei ?? "", "identity")),
        kv(ctx.t("id.imsi"), sensitive(ctx, "imsi", device?.imsi ?? "", "identity")),
        kv(ctx.t("id.msisdn"), device && !device.msisdn ? h("span", { class: "faint" }, ctx.t("id.msisdn_empty")) : sensitive(ctx, "phone", device?.msisdn ?? "", "identity")),
        // The SIM card's ICCID, where the router names it
        device?.iccid ? kv(ctx.t("id.iccid"), sensitive(ctx, "iccid", device.iccid, "identity")) : null
      )
    );

    const dnsServers = device ? [...device.wanDnsV4, ...device.wanDnsV6] : [];
    const dnsMasked = ctx.privacy.isMasked("network");
    mount(
      networkRoot,
      cardHead(ctx.t("net.title"), revealButton(ctx, "network")),
      h(
        "div",
        { class: "fs-card-body" },
        kv(ctx.t("net.wan_ipv4"), sensitive(ctx, "ip", device?.wanIpv4 ?? "", "network")),
        kv(ctx.t("net.wan_ipv6"), sensitive(ctx, "ip", device?.wanIpv6 ?? "", "network")),
        kv(ctx.t("net.dns"), dnsServers.length > 0 ? h("span", { class: "flex flex-col items-end" }, ...dnsServers.map((ip) => h("span", {}, displayValue("ip", ip, dnsMasked)))) : DASH),
        kv(ctx.t("net.mac"), sensitive(ctx, "mac", device?.macAddress ?? "", "network"))
      )
    );
  };

  ctx.store.subscribe("telemetry", render);
  ctx.privacy.onChange(render);
  ctx.tr.onChange(render);
  render();
}
