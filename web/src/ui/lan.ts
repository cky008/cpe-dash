import type { SipSettings } from "../../../src/network-rules.ts";
import type { LanChangeResponse, TerminalHostEntry, WriteFeature } from "../../../src/api-contract.ts";
import type { DhcpSettings, LanSection, LanSettings, UpnpMappings, ReservationChange } from "../../../src/lan-settings.ts";
import { normalizeMac } from "../../../src/access-state.ts";
import { canWrite, unconfirmedWrite } from "../core/device-access-view.ts";
import { displayValue } from "../core/privacy.ts";
import { DASH } from "../core/format.ts";
import { sameRouter, type AppContext } from "./context.ts";
import { h, icon, modalBackdrop, mount } from "./dom.ts";
import { revealButton, sensitive, visibleDeviceName } from "./sensitive.ts";
import { type LanPanel, domainPanel, ipPanel, portPanel } from "./security-rules.ts";
import { watchDialogsForToasts } from "./services.ts";
import { kv, runBusy } from "./widgets.ts";

/** One explicit read per panel. Closing the drawer discards the device's settings. */
export function openLan(ctx: AppContext, section: LanSection, host?: TerminalHostEntry): void {
  if (document.getElementById("lanDialog")) return;
  const dialog = h("dialog", { class: "modal modal-end", attrs: { id: "lanDialog", "aria-labelledby": "lanTitle" } });
  const currentRouter = sameRouter(ctx);
  const t = ctx.t;
  let state: LanSettings | null | undefined;
  // Rerendering labels or privacy masks keeps the local table and its original revision.
  let drafts = freshDrafts();
  function freshDrafts(): LanPanel["drafts"] { return { ip: {}, domain: {}, port: {} }; }
  let error = "";
  let busy = false;
  let request = 0;
  const ip = (value: string) => sensitive(ctx, "ip", value, "topology");
  const note = (text: string) => h("p", { class: "text-xs muted" }, text);
  const title = (text: string) => h("h4", { class: "text-sm font-bold" }, text);
  const action = (id: string, label: string, send: () => Promise<void>, style = "btn-primary") => {
    const button = h("button", { class: "btn btn-sm rounded-lg shrink-0 " + style, attrs: { type: "button" }, data: { action: id } }, label);
    button.addEventListener("click", () => runBusy(button, async () => {
      if (busy) return;
      busy = true;
      try { await send(); }
      catch (err) { ctx.toast(ctx.describeError(err), "error"); }
      finally { busy = false; }
    }));
    return button;
  };

  const read = async () => {
    const current = ++request;
    drafts = freshDrafts();
    state = undefined;
    error = "";
    render();
    try {
      const result = await ctx.api.lanSettings(section);
      if (current !== request) return;
      if (!currentRouter()) return;
      state = result.settings;
    } catch (err) {
      if (current !== request) return;
      error = ctx.describeError(err);
      state = null;
    }
    render();
  };

  const write = async (feature: WriteFeature, label: string, body: string[], send: () => Promise<LanChangeResponse>) => {
    if (unconfirmedWrite(ctx.store.state.scheduler, [feature])) body.push(t("ctl.experimental_note"));
    if (!await ctx.confirm({ title: label, body, confirmLabel: label, tone: "warning" })) return;
    if (!currentRouter()) return;
    const result = await send();
    if (!currentRouter()) return;
    if (!result.changed || !result.verified || ctx.store.state.sse.state !== "live") {
      ctx.toast(t(result.verified ? "lan.verified" : "ctl.write_partial"), result.verified ? "success" : "warning");
    }
    drafts = freshDrafts();
    state = result.settings;
    render();
  };

  const dhcp = ({ pool, reservations, revision }: DhcpSettings) => {
    const editable = pool && reservations && canWrite(ctx.store.state.scheduler, "dhcpReservation");
    const rows = h("div", { class: "space-y-2" });
    if (pool) {
      const lease = pool.leaseSeconds;
      rows.append(kv(t("lan.gateway"), ip(pool.gateway)), kv(t("lan.pool"), h("span", null, ip(pool.start), " – ", ip(pool.end))),
        kv(t("lan.lease"), lease === null ? DASH : lease % 3600 === 0 ? String(lease / 3600) + " h" : String(lease) + " s"),
        kv("DNS", pool.dns.length ? h("span", null, ...pool.dns.map(dns => h("span", { class: "block" }, ip(dns)))) : DASH));
      if (!pool.enabled) rows.append(note(t("lan.off")));
    }
    const change = (input: ReservationChange, address: string, name: string, replacing = false) => {
      const reserve = input.action === "reserve";
      const label = t(reserve ? "lan.reserve" : "lan.release");
      return action(reserve ? "reserve" : "release", label, () => {
        const mask = ctx.privacy.isMasked("topology");
        const body = [visibleDeviceName(ctx, name) || t("topo.unnamed"), displayValue("mac", input.macAddress, mask), displayValue("ip", address, mask)];
        if (replacing) body.push(t("lan.old"));
        body.push(t("lan.renew"));
        return write("dhcpReservation", label, body, () => ctx.api.dhcpReservation({ ...input, revision, confirm: true }));
      }, reserve ? "btn-primary" : "btn-ghost text-error");
    };
    const macAddress = host && normalizeMac(host.macAddress);
    const old = reservations?.find(e => e.macAddress === macAddress);
    if (host && macAddress && editable && pool.enabled && old?.ipAddress !== host.ipv4Address) {
      const ipAddress = host.ipv4Address;
      rows.append(h("div", { class: "flex items-center gap-2 py-2" },
        h("div", { class: "min-w-0 flex-1" }, h("div", { class: "truncate font-medium" }, visibleDeviceName(ctx, host.displayName) || t("topo.unnamed")), ip(ipAddress)),
        change({ action: "reserve", macAddress, ipAddress, expectedIp: old?.ipAddress ?? "" }, ipAddress, host.displayName, !!old)));
    }
    rows.append(title(t("lan.reservations")));
    if (!pool || !reservations) rows.append(note(t("lan.read")));
    if (!reservations?.length && reservations) rows.append(note(t("lan.empty")));
    for (const r of reservations ?? []) {
      const name = r.name || ctx.store.state.topology?.hosts.find(h => normalizeMac(h.macAddress) === r.macAddress)?.displayName || "";
      rows.append(h("div", { class: "flex items-center gap-2 py-2" },
        h("div", { class: "min-w-0 flex-1" }, h("div", { class: "font-medium truncate" }, visibleDeviceName(ctx, name) || t("topo.unnamed")),
          ip(r.ipAddress), h("div", { class: "text-xs muted" }, sensitive(ctx, "mac", r.macAddress, "topology"))),
        editable ? change({ action: "remove", macAddress: r.macAddress, expectedIp: r.ipAddress }, r.ipAddress, name) : null));
    }
    return rows;
  };

  const mappings = ({ enabled, entries }: UpnpMappings) => {
    const rows = h("div", { class: "space-y-2" }, note(t("lan.mappingNote")));
    if (!entries.length) rows.append(note(t(enabled ? "lan.upnpEmpty" : "lan.upnpOff")));
    for (const entry of entries) {
      const host = ctx.store.state.topology?.hosts.find(h => h.active && h.ipv4Address === entry.internalClient);
      rows.append(h("div", { class: "rounded-xl bg-base-200/50 p-3 space-y-1" },
        h("div", { class: "text-sm font-bold break-all" }, visibleDeviceName(ctx, host?.displayName ?? "") || t("lan.upnpClient")),
        ip(entry.internalClient), h("p", { class: "num text-sm" }, entry.protocol + " · WAN " + entry.externalPort + " → LAN " + entry.internalPort),
        entry.description && !ctx.privacy.isMasked("topology") && h("p", { class: "text-xs muted break-all" }, entry.description)));
    }
    return rows;
  };

  const sip = ({ enabled, port, revision, conflict }: SipSettings) => {
    const rows = h("div", { class: "space-y-3" }, note(t("lan.sipNote")));
    const label = t("lan.sipAlg");
    const status = (on: boolean, value: number) => t(on ? "lan.on" : "lan.offRule") + " · " + value;
    if (conflict || !canWrite(ctx.store.state.scheduler, "sipAlg")) {
      rows.append(kv(label, status(enabled, port)));
      if (conflict) rows.append(note(t("lan.sipConflict") + " " + t(`lan.sip_${conflict}`)));
      return rows;
    }
    const toggle = h("input", { class: "toggle toggle-sm", attrs: { name: "enabled", type: "checkbox", role: "switch" } });
    toggle.checked = enabled;
    const field = h("input", { class: "input input-sm w-full", attrs: { name: "port", value: String(port), inputmode: "numeric", maxlength: "5" } });
    const save = action("save", t("common.save"), async () => {
      const next = { enabled: toggle.checked, port: toggle.checked ? Number(field.value) : port, revision };
      await write("sipAlg", label, [status(enabled, port) + " → " + status(next.enabled, next.port), t("lan.sipNote")],
        () => ctx.api.sipAlg({ ...next, confirm: true }));
    });
    const sync = () => {
      field.disabled = !toggle.checked;
      if (!toggle.checked) field.value = String(port);
      save.disabled = !/^[1-9]\d{0,4}$/.test(field.value) || Number(field.value) > 65535 ||
        (toggle.checked === enabled && Number(field.value) === port);
    };
    toggle.addEventListener("change", sync);
    field.addEventListener("input", sync);
    sync();
    rows.append(h("label", { class: "flex items-center gap-2" }, toggle, label),
      h("label", { class: "block text-xs" }, t("lan.sipPort"), field), save);
    return rows;
  };

  const contents = (data: LanSettings) => {
    const panel = { ctx, action, write, drafts };
    switch (data.section) {
      case "dhcp": return dhcp(data);
      case "upnpMappings": return mappings(data);
      case "ipFilter": return ipPanel(panel, data);
      case "domainFilter": return domainPanel(panel, data);
      case "sipAlg": return sip(data);
      case "routerLog": {
        const rows = h("div", { class: "space-y-2" }, note(t("lan.logNote")));
        if (!data.lineCount) rows.append(note(t("lan.logEmpty")));
        else if (data.redacted || ctx.privacy.isMasked("topology")) rows.append(note(t("lan.logPrivate")));
        else {
          rows.append(note(t("lan.logCount", { n: data.lineCount })));
          if (data.truncated) rows.append(note(t("lan.logLimited")));
          rows.append(h("pre", { class: "text-xs whitespace-pre-wrap break-all bg-base-200/50 p-3 rounded-xl" }, data.lines.join("\n")));
        }
        return rows;
      }
      case "portForward": return portPanel(panel, data);
    }
  };

  const render = () => {
    if (!dialog.open) return;
    const refresh = action("refresh", t("topo.refresh"), read, "btn-ghost");
    refresh.disabled = state === undefined;
    const sections = ctx.store.state.scheduler?.device?.lanSections ?? [];
    const tabs = h("div", { class: "flex flex-wrap gap-1" });
    for (const key of sections) {
      const tab = action(key, t(`lan.${key}`), async () => { section = key; await read(); }, key === section ? "btn-neutral" : "btn-ghost");
      tab.setAttribute("aria-pressed", String(key === section));
      tabs.append(tab);
    }
    mount(dialog, h("div", { class: "modal-box h-full max-h-dvh w-full sm:max-w-md rounded-none sm:rounded-l-2xl p-0 flex flex-col" },
      h("div", { class: "flex items-center gap-2 px-5 pt-5 pb-3 border-b border-base-content/[0.06]" },
        h("h3", { class: "text-lg font-bold serif mr-auto", attrs: { id: "lanTitle" } }, t("lan.title")),
        revealButton(ctx, "topology"), refresh,
        h("form", { attrs: { method: "dialog" } }, h("button", { class: "btn btn-ghost btn-sm btn-circle", attrs: { "aria-label": t("common.close") } }, icon("x")))),
      h("div", { class: "flex-1 overflow-y-auto px-5 py-4 space-y-3 text-sm", attrs: { "aria-live": "polite" } },
        sections.length > 1 ? tabs : title(t(`lan.${section}`)),
        state === undefined ? h("span", { class: "loading loading-spinner loading-sm" }) : !state ? note(error || t("dev.unavailable")) :
          contents(state))),
      modalBackdrop(t("common.close")));
  };
  const privacy = ctx.privacy.onChange(render);
  const language = ctx.tr.onChange(render);
  const connection = ctx.store.subscribe(["topology", "accessControl"], () => {
    if (dialog.open && !currentRouter()) {
      request++;
      dialog.close();
    }
  });
  dialog.addEventListener("close", () => { privacy(); language(); connection(); dialog.remove(); }, { once: true });
  document.body.append(dialog);
  watchDialogsForToasts(dialog);
  dialog.showModal();
  void read();
}
