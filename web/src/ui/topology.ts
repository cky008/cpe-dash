import { accessHosts, normalizeMac } from "../../../src/access-state.ts";
import type { TerminalAccessMedium, TerminalHostEntry } from "../../../src/api-contract.ts";
import { lazyLoad, loaded } from "../core/feedback.ts";
import { DASH, formatAgo, formatCountdown } from "../core/format.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";
import { sameRouter, type AppContext } from "./context.ts";
import { byId, h, icon, mount, setText } from "./dom.ts";
import { sensitive, visibleDeviceName } from "./sensitive.ts";
import { canEditNickname, canWrite, unavailableSection, writeReason } from "../core/device-access-view.ts";
import { cardHead, emptyState, runBusy, unavailableState } from "./widgets.ts";

/** `short` is the phone label: the row's icon already says wired, Wi-Fi or not known. */
const MEDIUM: Readonly<Record<TerminalAccessMedium, { key: MessageKey; short: string; kind: string; icon: string; wired: boolean }>> = {
  LAN_1000M: { key: "topo.lan_1000m", short: "1000M", kind: "lan", icon: "ethernet", wired: true },
  LAN_100M: { key: "topo.lan_100m", short: "100M", kind: "lan", icon: "ethernet", wired: true },
  LAN_OTHER: { key: "topo.lan_other", short: "LAN", kind: "lan", icon: "ethernet", wired: true },
  WIFI_5G: { key: "topo.wifi_5", short: "5 GHz", kind: "wifi5", icon: "wifi", wired: false },
  WIFI_2_4G: { key: "topo.wifi_24", short: "2.4 GHz", kind: "wifi24", icon: "wifi", wired: false },
  WIFI_OTHER: { key: "topo.wifi_other", short: "Wi-Fi", kind: "wifi5", icon: "wifi", wired: false },
  // A DHCP lease: the router does not say how the device is connected
  UNKNOWN: { key: "topo.link_unknown", short: DASH, kind: "lan", icon: "network", wired: true },
};

/**
 * Client list with LAN 1000M / 2.4G / 5G badges, live lease countdowns and, for Wi-Fi clients, a
 * Block / Restore action (Wi-Fi MAC filter). That column, the access-control panel and every
 * confirmation come from ./access.ts, loaded right after the first paint with the access state.
 */
export function mountTopology(ctx: AppContext): void {
  const root = byId("topologyCard");
  let showOffline = false;
  let access: (typeof import("./access.ts"))["topologyAccess"] | null = null;
  const accessModule = () => ctx.panel(import("./access.ts"));
  // Not kept when it fails, so the next click loads it again and says why it could not
  const accessPanel = lazyLoad(() => accessModule().then((m) => m.mountAccessPanel(ctx)), (err) => ctx.toast(ctx.describeError(err), "error"));
  let agoLabel: HTMLElement | null = null;
  /** Lease cells to tick each second, with their expiry instant. */
  let leaseCells: Array<{ el: HTMLElement; expiresAtMs: number }> = [];

  const refresh = (button: HTMLButtonElement): void =>
    runBusy(button, async () => {
      try {
        const current = sameRouter(ctx, "topology");
        const res = await ctx.api.refreshTopology();
        if (!current(res.topology)) return;
        ctx.store.update({ topology: res.topology, scheduler: res.schedulerStatus }, ["topology", "scheduler"]);
      } catch (err) {
        ctx.toast(ctx.describeError(err), "error");
      }
    });

  const lanButton = (host?: TerminalHostEntry): HTMLElement | null => {
    const device = ctx.store.state.scheduler?.device;
    const available = device?.lanSections;
    if (!available?.length || (host && (!host.active || !host.ipv4Address || !available.includes("dhcp") || !canWrite(ctx.store.state.scheduler, "dhcpReservation")))) return null;
    const button = h("button", {
      class: "btn btn-ghost btn-xs rounded-lg gap-1", attrs: { type: "button" }, data: { action: host ? "reserve-ip" : "lan" },
    }, host ? ctx.t("lan.reserve") : ctx.t(available.length === 1 ? `lan.${available[0]!}` : "lan.title"));
    button.addEventListener("click", () => runBusy(button, async () => {
      const current = sameRouter(ctx);
      try {
        const { openLan } = await loaded(import("./lan.ts"));
        if (current()) openLan(ctx, host ? "dhcp" : available[0]!, host);
      }
      catch (err) { ctx.toast(ctx.describeError(err), "error"); }
    }));
    return button;
  };

  const nicknameButton = (host: TerminalHostEntry): HTMLElement | null => {
    if (!host.nickname || !canEditNickname(ctx.store.state.scheduler, host.nickname.mode === "local" || !!host.nickname.needsBinding)) return null;
    const conflict = host.nickname.mode === "conflict";
    const label = ctx.t(host.nickname.needsBinding ? "topo.check_name" : conflict ? "topo.name_conflict" : "topo.rename");
    const button = h("button", {
      class: conflict ? "btn btn-xs btn-outline btn-warning shrink-0 rounded-lg" : "btn btn-ghost btn-xs btn-square shrink-0 rounded-lg muted",
      title: label, data: { action: "nickname", ...(conflict ? { nameConflict: "1" } : {}) },
      attrs: { type: "button", "aria-label": label + " · " + (visibleDeviceName(ctx, host.displayName, host.macAddress) || ctx.privacy.deviceAddress(host.macAddress)) },
    }, conflict ? label : icon("pencil", "text-sm"));
    button.addEventListener("click", () => runBusy(button, async () => {
      const current = sameRouter(ctx);
      try {
        const { openNickname } = await loaded(import("./nickname.ts"));
        if (current()) openNickname(ctx, host);
      } catch (err) { ctx.toast(ctx.describeError(err), "error"); }
    }));
    return button;
  };

  const hostRow = (host: TerminalHostEntry, capturedAtMs: number, locked: boolean, leases: boolean): HTMLElement => {
    const offline = !leases && !host.active;
    const medium = MEDIUM[host.medium];
    const blocked = access?.isBlocked(ctx, host) ?? false;
    const edit = nicknameButton(host);
    const ipv6 = host.ipv6Addresses.find((a) => !a.toLowerCase().startsWith("fe80")) ?? host.ipv6Addresses[0] ?? "";
    let lease: HTMLElement;
    if (host.leaseTimeRemainingSec === null || host.leaseTimeRemainingSec <= 0) {
      lease = h("span", { class: "text-xs faint" }, host.addressSource.toUpperCase() === "STATIC" ? ctx.t("topo.static") : DASH);
    } else {
      lease = h("span", { class: "num text-xs" }, formatCountdown(host.leaseTimeRemainingSec, ctx.tr.locale));
      leaseCells.push({ el: lease, expiresAtMs: capturedAtMs + host.leaseTimeRemainingSec * 1000 });
    }
    return h(
      "tr",
      { class: offline ? "is-offline" : "" },
      h(
        "td",
        { class: "max-w-[14rem]" },
        h(
          "div",
          { class: "flex items-center gap-2 min-w-0" },
          icon(medium.icon, "muted shrink-0"),
          h(
            "div",
            { class: "min-w-0" },
            // DHCP / mDNS names are untrusted: text node only (contract §2.3)
            h("div", { class: "flex min-w-0 items-center gap-1" },
              h("span", { class: "font-medium truncate" }, visibleDeviceName(ctx, host.displayName, host.macAddress) || ctx.t("topo.unnamed")),
              edit),
            host.routerDisplayName !== undefined && (!edit || host.nickname?.mode !== "conflict")
              ? h("div", { class: "text-[0.6875rem] text-primary" }, ctx.t("topo.name_here")) : null,
            h("div", { class: "text-[0.6875rem] faint" }, sensitive(ctx, "mac", host.macAddress, "topology")),
            // Phones hide the address column; the IPv4 stays visible under the name
            h("div", { class: "text-[0.6875rem] faint sm:hidden" }, sensitive(ctx, "ip", host.ipv4Address, "topology")),
            lanButton(host)
          )
        )
      ),
      h(
        "td",
        null,
        h("span", { class: "fs-badge", data: { kind: medium.kind } }, icon(medium.icon), h("span", { class: "hidden sm:inline" }, ctx.t(medium.key)), h("span", { class: "sm:hidden" }, medium.short)),
        blocked && access ? access.badge(ctx, host) : offline ? h("span", { class: "fs-badge ml-1" }, ctx.t("topo.offline")) : null
      ),
      h(
        "td",
        { class: "text-xs leading-tight hidden sm:table-cell" },
        h("div", { class: "whitespace-nowrap" }, sensitive(ctx, "ip", host.ipv4Address, "topology")),
        ipv6 ? h("div", { class: "faint" }, sensitive(ctx, "ip", ipv6, "topology")) : null
      ),
      h(
        "td",
        { class: "num text-xs whitespace-nowrap hidden sm:table-cell" },
        host.negotiatedRateMbps ? `${host.negotiatedRateMbps} Mbps` : DASH,
        host.rssi !== null && !medium.wired ? h("div", { class: "faint" }, `RSSI ${host.rssi}`) : null
      ),
      h("td", { class: "text-right whitespace-nowrap hidden sm:table-cell" }, lease),
      locked ? null : access ? access.cell(ctx, host) : h("td", { class: "text-right faint" }, DASH)
    );
  };

  const render = (): void => {
    const topology = ctx.store.state.topology;
    const leases = topology?.source === "dhcp-leases";
    const title = ctx.t(leases ? "topo.leases" : "topo.title");
    const locked = !canWrite(ctx.store.state.scheduler, "accessControl") && !canWrite(ctx.store.state.scheduler, "firewallMacFilter");
    const missing = unavailableSection(ctx.store.state.scheduler, "topology");
    leaseCells = [];
    const refreshBtn = h("button", { class: "btn btn-ghost btn-xs rounded-lg gap-1", attrs: { type: "button" } }, icon("refresh"), ctx.t("topo.refresh"));
    refreshBtn.addEventListener("click", () => refresh(refreshBtn));
    const accessBtn = h("button", { class: "btn btn-ghost btn-xs rounded-lg gap-1", attrs: { type: "button" } }, icon("shield"), ctx.t("topo.access"));
    accessBtn.addEventListener("click", () =>
      runBusy(accessBtn, () => accessPanel().then((panel) => panel.open(), () => undefined))
    );
    const offlineToggle = h("input", { class: "toggle toggle-xs", attrs: { type: "checkbox", role: "switch" } });
    offlineToggle.checked = showOffline;
    offlineToggle.addEventListener("change", () => {
      showOffline = offlineToggle.checked;
      render();
    });
    // On every width: on a phone it is the card's only sign of how old the list is
    agoLabel = h("span", { class: "text-[0.6875rem] faint" });

    let body: HTMLElement;
    if (missing) {
      body = unavailableState(ctx.t, "network", missing.code);
    } else if (!topology) {
      // Not read yet: waiting, not "no devices online"
      body = emptyState("network", ctx.t("topo.waiting"));
    } else {
      // Show incomplete rows separately. They have no reliable identifier
      // for merging and remain unavailable to the address pickers.
      const known = accessHosts(topology.hosts);
      const hosts = [...known.values(), ...topology.hosts.filter(row => !normalizeMac(row.macAddress))]
        // Blocked devices drop offline; keep them listed so they can be restored
        .filter((host) => leases || showOffline || host.active || (access?.isBlocked(ctx, host) ?? false))
        .sort((a, b) => Number(b.active) - Number(a.active) || a.medium.localeCompare(b.medium) || a.displayName.localeCompare(b.displayName));
      const wired = Object.entries(topology.countsByMedium).reduce((n, [m, c]) => n + (m.startsWith("LAN") ? c : 0), 0);
      const wireless = Object.entries(topology.countsByMedium).reduce((n, [m, c]) => n + (m.startsWith("WIFI") ? c : 0), 0);
      body = h(
        "div",
        { class: "space-y-2" },
        h("div", { class: "text-xs muted" }, leases ? ctx.t("topo.lease_only") : ctx.t("topo.summary", { active: wired + wireless + topology.countsByMedium.UNKNOWN, eth: wired, wifi: wireless }), topology.source === "wlan/host-list" ? h("span", { class: "faint" }, ` · ${ctx.t("dev.wifi_only")}`) : null),
        !locked && access ? access.status(ctx) : null,
        // Their owner turned renaming off: the missing pencils are not a fault, and nothing is saved locally instead
        hosts.length > 0 && writeReason(ctx.store.state.scheduler, "deviceNickname") === "disabled" ? h("p", { class: "text-xs muted", data: { role: "rename-off" } }, ctx.t("topo.rename_off")) : null,
        topology.unidentifiedActive ? h("p", { class: "text-xs muted" }, ctx.t("topo.unidentified")) : null,
        hosts.length === 0
          ? topology.unidentifiedActive ? null : emptyState("network", ctx.t(leases ? "topo.no_leases" : "topo.empty"))
          : h(
              "div",
              { class: "overflow-x-auto max-h-[32rem] overflow-y-auto @container/topology", data: { keepScroll: "" } },
              h(
                "table",
                { class: "fs-table" },
                h("caption", { class: "sr-only" }, title),
                h(
                  "thead",
                  null,
                  h(
                    "tr",
                    null,
                    ...(locked ? (["topo.device", "topo.link", "topo.address", "topo.rate", "topo.lease"] as const) : (["topo.device", "topo.link", "topo.address", "topo.rate", "topo.lease", "topo.action"] as const)).map((k, i) =>
                      h("th", { class: `${i >= 4 ? "text-right" : ""} ${i >= 2 && i <= 4 ? "hidden sm:table-cell" : ""}`.trim(), ...(k === "topo.rate" ? { title: ctx.t("topo.rate_hint") } : {}) }, ctx.t(k))
                    )
                  )
                ),
                h("tbody", null, ...hosts.map((host) => hostRow(host, topology.capturedAtMs, locked, leases)))
              )
            )
      );
    }

    mount(
      root,
      cardHead(title, agoLabel, leases ? null : h("label", { class: "inline-flex items-center gap-1.5 text-xs muted cursor-pointer" }, offlineToggle, ctx.t("topo.show_offline")), lanButton(), locked ? null : accessBtn, refreshBtn),
      h("div", { class: "fs-card-body pt-1" }, body)
    );
    tick();
  };

  const tick = (): void => {
    const now = ctx.now();
    for (const cell of leaseCells) setText(cell.el, formatCountdown((cell.expiresAtMs - now) / 1000, ctx.tr.locale));
    const captured = ctx.store.state.topology?.capturedAtMs;
    if (agoLabel && captured) setText(agoLabel, ctx.t("topo.updated", { ago: formatAgo(captured, now, ctx.tr.locale) }));
  };

  ctx.store.subscribe(["topology", "accessControl", "scheduler"], render);
  void accessModule()
    .then(mod => {
      access = mod.topologyAccess;
      render();
    })
    .catch(() => undefined);
  ctx.privacy.onChange(render);
  ctx.tr.onChange(render);
  ctx.onTick(tick);
  render();
}
