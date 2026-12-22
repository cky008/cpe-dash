import type { SipSettings } from "../../../src/network-rules.ts";
import type { LanChangeResponse, TerminalHostEntry, WriteFeature } from "../../../src/api-contract.ts";
import { type DhcpSettings, type LanSection, type LanSettings, type UpnpMappings, onLan } from "../../../src/lan-settings.ts";
import { normalizeMac } from "../../../src/access-state.ts";
import { isWriteFeature } from "../../../src/features.ts";
import { canWrite, unconfirmedWrite, writeReason } from "../core/device-access-view.ts";
import { displayValue } from "../core/privacy.ts";
import { DASH } from "../core/format.ts";
import { sameRouter, type AppContext } from "./context.ts";
import { h, icon, modalBackdrop, mount } from "./dom.ts";
import { deviceLabel, revealButton, sensitive, visibleDeviceName } from "./sensitive.ts";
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
  let selected = host;
  let reservedIp: string | undefined;
  function freshDrafts(): LanPanel["drafts"] { return { ip: {}, domain: {}, port: {} }; }
  let error = "";
  let busy = false;
  const fields = h("fieldset", { class: "flex-1 min-w-0 overflow-y-auto px-5 py-4 space-y-3 text-sm", attrs: { "aria-live": "polite" } });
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
    reservedIp = undefined;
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
    // Keep the eye and close buttons available, but don't accept new edits
    // while a confirmed save could replace this revision and all its drafts.
    fields.disabled = true;
    let result: LanChangeResponse;
    try { result = await send(); }
    finally { fields.disabled = false; }
    if (!currentRouter()) return;
    if (!result.changed || !result.verified || ctx.store.state.sse.state !== "live") {
      // Read back but different is not the same as no reading at all, or as a list the router hides by now.
      const read = result.settings && !("hidden" in result.settings && result.settings.hidden);
      ctx.toast(t(result.verified ? "lan.verified" : read ? "lan.mismatch" : "ctl.write_partial"), result.verified ? "success" : "warning");
    }
    drafts = freshDrafts();
    reservedIp = undefined;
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
    const device = selected;
    const macAddress = device && normalizeMac(device.macAddress);
    const old = reservations?.find(e => e.macAddress === macAddress);
    const masked = ctx.privacy.isMasked("topology");
    const address = (value: string) => displayValue("ip", value, masked);
    if (device && macAddress && pool?.enabled && reservations && editable) {
      const currentIp = device.ipv4Address;
      reservedIp ??= old?.ipAddress ?? currentIp;
      const field = h("input", { class: "input input-sm min-w-0 w-full num", data: { focusKey: "reserved-" + masked }, attrs: {
        type: "text", name: "reservedIp", inputmode: "decimal", autocomplete: "off", spellcheck: "false",
        "aria-describedby": "fsReservationHint",
      } });
      // Keep the address in the draft when the owner masks this drawer.
      // An empty draft is invalid, never a request to revert to the old lease.
      const show = () => {
        field.value = masked ? "" : reservedIp ?? "";
        field.placeholder = masked && reservedIp ? address(reservedIp) : "IPv4";
      };
      const label = t(old ? "lan.changeIp" : "lan.reserve");
      const save = action("reserve", label, async () => {
        if (!reservedIp || field.getAttribute("aria-invalid") === "true") return;
        const ipAddress = reservedIp;
        const body = [deviceLabel(ctx, device.displayName, macAddress), t("lan.currentIp") + " " + address(currentIp)];
        if (old) body.push(t("lan.beforeIp") + " " + address(old.ipAddress));
        body.push(t("lan.targetIp") + " " + address(ipAddress), t("lan.renew"));
        await write("dhcpReservation", label, body, () => ctx.api.dhcpReservation({
          action: "reserve", macAddress, ipAddress, currentIp, expectedIp: old?.ipAddress ?? "", revision, confirm: true,
        }));
      });
      const hint = h("p", { class: "text-xs", attrs: { id: "fsReservationHint" } });
      const validate = () => {
        const value = reservedIp ?? "";
        const inUse = reservations.some(r => r.macAddress !== macAddress && r.ipAddress === value) ||
          ctx.store.state.topology?.hosts.some(h => h.active && h.ipv4Address === value && normalizeMac(h.macAddress) !== macAddress);
        const invalid = !onLan(value, pool.gateway, pool.netmask) ? "lan.outside" : inUse ? "lan.occupied" : null;
        save.disabled = invalid !== null || old?.ipAddress === value;
        field.setAttribute("aria-invalid", String(!!invalid));
        hint.className = "text-xs " + (invalid ? "text-error" : "muted");
        hint.textContent = t(invalid ?? (masked ? "lan.maskedIp" : "lan.chooseIp"));
      };
      field.addEventListener("input", () => { reservedIp = field.value.trim(); validate(); });
      field.addEventListener("blur", show);
      field.addEventListener("keydown", e => {
        if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); field.blur(); save.click(); }
      });
      show();
      validate();
      rows.append(h("div", { class: "space-y-2 bg-base-200/50 rounded-xl p-3" },
        h("p", { class: "font-medium break-words" }, deviceLabel(ctx, device.displayName, macAddress)),
        kv(t("lan.currentIp"), ip(currentIp)),
        h("div", { class: "flex flex-wrap items-end gap-2" },
          h("label", { class: "flex-1 min-w-32 space-y-1" }, h("span", { class: "text-xs muted" }, t("lan.targetIp")), field),
          save),
        hint));
    }
    rows.append(title(t("lan.reservations")));
    if (!pool || !reservations) rows.append(note(t("lan.read")));
    if (!reservations?.length && reservations) rows.append(note(t("lan.empty")));
    for (const r of reservations ?? []) {
      const entry = ctx.store.state.topology?.hosts.find(h => normalizeMac(h.macAddress) === r.macAddress && h.active && h.ipv4Address);
      const name = r.name || entry?.displayName || "";
      // The cached device list can lag behind the reservation, or behind the lease itself.
      const listedIp = entry && entry.ipv4Address !== r.ipAddress ? entry.ipv4Address : null;
      const release = action("release", t("lan.release"), () => write("dhcpReservation", t("lan.release"),
        [deviceLabel(ctx, name, r.macAddress), t("lan.targetIp") + " " + address(r.ipAddress),
          ...(listedIp ? [t("lan.listedIp") + " " + address(listedIp)] : []), t("lan.releaseNote")],
        () => ctx.api.dhcpReservation({ action: "remove", macAddress: r.macAddress, expectedIp: r.ipAddress, revision, confirm: true })),
        "btn-ghost text-error");
      const edit = entry && pool?.enabled && r.macAddress !== macAddress ? action("edit-reservation", t("lan.edit"), async () => {
        selected = entry;
        reservedIp = r.ipAddress;
        render();
        dialog.querySelector<HTMLInputElement>("input[name=reservedIp]")?.focus();
      }, "btn-ghost") : null;
      rows.append(h("div", { class: "flex flex-wrap items-center gap-2 py-2" },
        h("div", { class: "flex-1 min-w-32" }, h("div", { class: "font-medium truncate" }, visibleDeviceName(ctx, name, r.macAddress) || t("topo.unnamed")),
          ip(r.ipAddress), h("div", { class: "text-xs muted" }, sensitive(ctx, "mac", r.macAddress, "topology")),
          listedIp && h("div", { class: "text-xs muted", data: { leasePending: "1" } },
            t("lan.listedIp"), " ", ip(listedIp), h("p", null, t("lan.listedNote")))),
        editable ? h("div", { class: "flex flex-wrap gap-1" }, edit, release) : null));
    }
    return rows;
  };

  const mappings = ({ enabled, entries }: UpnpMappings) => {
    const rows = h("div", { class: "space-y-2" }, note(t(entries.length ? "lan.mappingNote" : enabled ? "lan.upnpEmpty" : "lan.upnpOff")));
    for (const entry of entries) {
      const host = ctx.store.state.topology?.hosts.find(h => h.active && h.ipv4Address === entry.internalClient);
      rows.append(h("div", { class: "rounded-xl bg-base-200/50 p-3 space-y-1" },
        h("div", { class: "text-sm font-bold break-all" }, visibleDeviceName(ctx, host?.displayName ?? "", host?.macAddress) || t("lan.upnpClient")),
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
    toggle.checked = drafts.sip?.enabled ?? enabled;
    const field = h("input", { class: "input input-sm w-full", attrs: { name: "port", value: drafts.sip?.port ?? String(port), inputmode: "numeric", maxlength: "5" } });
    const save = action("save", t("common.save"), async () => {
      const next = { enabled: toggle.checked, port: toggle.checked ? Number(field.value) : port, revision };
      await write("sipAlg", label, [status(enabled, port) + " → " + status(next.enabled, next.port), t("lan.sipNote")],
        () => ctx.api.sipAlg({ ...next, confirm: true }));
    });
    const sync = () => {
      field.disabled = !toggle.checked;
      if (!toggle.checked) field.value = String(port);
      drafts.sip = { enabled: toggle.checked, port: field.value };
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
    // The router offers this panel, so nothing back means a failed read. It is neither an empty list nor a missing feature.
    const missing = !sections.includes(section) ? "dev.unavailable" : section === "upnpMappings" ? "lan.mappingUnread" : "lan.read";
    const tabs = h("div", { class: "flex flex-wrap gap-1" });
    for (const key of sections) {
      const tab = action(key, t(`lan.${key}`), async () => { section = key; await read(); }, key === section ? "btn-neutral" : "btn-ghost");
      tab.setAttribute("aria-pressed", String(key === section));
      tabs.append(tab);
    }
    // Readable but not writable: the settings still show, and this says why the buttons are missing
    const feature = section === "dhcp" ? "dhcpReservation" : section;
    const { scheduler } = ctx.store.state;
    const reason = !isWriteFeature(feature) || canWrite(scheduler, feature) ? null : writeReason(scheduler, feature);
    const why = reason && (reason === "disabled" ? "lan.writeOff" : reason === "insufficient" ? "lan.writeUnread" : "lan.writeNone");
    mount(fields, sections.length > 1 ? tabs : title(t(`lan.${section}`)), why && h("p", { class: "text-xs muted", data: { role: "write-off" } }, t(why)),
      state === undefined ? h("span", { class: "loading loading-spinner loading-sm" }) : !state ? note(error || t(missing)) :
        contents(state));
    mount(dialog, h("div", { class: "modal-box h-full max-h-dvh w-full sm:max-w-md rounded-none sm:rounded-l-2xl p-0 flex flex-col" },
      h("div", { class: "flex items-center gap-2 px-5 pt-5 pb-3 border-b border-base-content/[0.06]" },
        h("h3", { class: "text-lg font-bold serif mr-auto", attrs: { id: "lanTitle" } }, t("lan.title")),
        revealButton(ctx, "topology"), refresh,
        h("form", { attrs: { method: "dialog" } }, h("button", { class: "btn btn-ghost btn-sm btn-circle", attrs: { "aria-label": t("common.close") } }, icon("x")))),
      fields),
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
