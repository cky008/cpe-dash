import type { SipSettings } from "../../../src/network-rules.ts";
import type { LanChangeResponse, TerminalHostEntry, WriteFeature } from "../../../src/api-contract.ts";
import { type DhcpSettings, type LanSection, type LanSettings, type UpnpMappings, onLan } from "../../../src/lan-settings.ts";
import { normalizeMac } from "../../../src/access-state.ts";
import { isWriteFeature } from "../../../src/features.ts";
import { canWrite, unconfirmedWrite, writeReason } from "../core/device-access-view.ts";
import { displayValue } from "../core/privacy.ts";
import { DASH } from "../core/format.ts";
import { sameRouter, type AppContext } from "./context.ts";
import { tellNotRead } from "./not-read.ts";
import { FRESH_READ_MS, sameReading } from "../core/router-groups.ts";
import { h, holdsUnsavedWork, mount, typingIn } from "./dom.ts";
import { deviceLabel, sensitive, visibleDeviceName } from "./sensitive.ts";
import { type LanPanel, domainPanel, ipPanel, portPanel } from "./security-rules.ts";
import { kv, runBusy } from "./widgets.ts";

/** One LAN panel, drawn as the body of the card that names it. */
export interface LanOptions {
  section: LanSection;
  /** Read it at once. Otherwise nothing is read until its owner asks. */
  read: boolean;
  host?: TerminalHostEntry;
  /** Whether a list is in force, when its owner knows better than the last read (a switch written since). Undefined: as read. */
  active?: () => boolean | undefined;
  /** What a list that is not in force says in place of the plain line. Undefined: the plain line. */
  inactive?: () => HTMLElement | undefined;
  /** A read came back. */
  onRead?: () => void;
  /** The connection now points at another router: what was read is no longer this router's. */
  onGone(): void;
}

/** Each read is one login. Disposing of the panel discards what it read. */
export function mountLan(ctx: AppContext, root: HTMLElement, options: LanOptions): { dispose(): void; redraw(): void; read(): Promise<void>; refresh(): Promise<void> } {
  let section = options.read ? options.section : undefined;
  const host = options.host;
  let alive = true;
  const currentRouter = sameRouter(ctx);
  const t = ctx.t;
  let state: LanSettings | null | undefined;
  // Rerendering labels or privacy masks keeps the local table and its original revision.
  let drafts = freshDrafts();
  let selected = host;
  let reservedIp: string | undefined;
  /** The address to reserve was typed or picked here, not taken from the reading. */
  let reservedTyped = false;
  function freshDrafts(): LanPanel["drafts"] { return { ip: {}, domain: {}, port: {} }; }
  const dropDrafts = (): void => {
    drafts = freshDrafts();
    reservedIp = undefined;
    reservedTyped = false;
  };
  /** Whether something here is being filled in or staged that the router does not have yet. */
  const edited = (): boolean =>
    typingIn(root) || reservedTyped || drafts.sip?.dirty === true || [drafts.ip, drafts.domain, drafts.port].some((draft) => draft.dirty === true || draft.editing !== undefined);
  const noLongerHeld = holdsUnsavedWork(edited);
  let error = "";
  let busy = false;
  const fields = h("fieldset", { class: "min-w-0 space-y-3 text-sm", attrs: { "aria-live": "polite" } });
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
    // Asked for, by its own button or the drawer's: a panel that waited is read from now on
    section = options.section;
    const current = ++request;
    dropDrafts();
    state = undefined;
    error = "";
    render();
    try {
      const result = await ctx.api.lanSettings(options.section);
      if (current !== request) return;
      if (!currentRouter()) return;
      state = result.settings;
      readMs = ctx.now();
      options.onRead?.();
    } catch (err) {
      if (current !== request) return;
      error = ctx.describeError(err);
      state = null;
    }
    render();
  };

  let readMs = 0;
  /** Before a change: read the panel once more, unless it was just read. False when it differs from what was on screen, which now shows the new one. */
  const current = async (quiet = false): Promise<boolean> => {
    const before = state;
    // A card whose read failed is read again by the read nobody asked for, and says nothing when it fails once more
    if (quiet && before === null && section) {
      const result = await ctx.api.lanSettings(options.section).catch(() => null);
      if (!alive || !currentRouter() || state !== null || !result?.settings) return false;
      error = "";
      state = result.settings;
      readMs = ctx.now();
      options.onRead?.();
      render();
      return false;
    }
    // Read a moment ago (as its group was shown, by a change just made): not again, asked for or not
    if (!before || ctx.now() - readMs < FRESH_READ_MS) return true;
    let result: Awaited<ReturnType<AppContext["api"]["lanSettings"]>>;
    try {
      result = await ctx.api.lanSettings(options.section);
    } catch (err) {
      if (!quiet) ctx.toast(ctx.describeError(err), "error");
      return false;
    }
    if (!alive || !currentRouter() || state !== before) return false;
    // Nothing back: the daemon could not read just then (someone on the router's own page, a pause)
    if (!result.settings) {
      if (!quiet) tellNotRead(ctx);
      return false;
    }
    readMs = ctx.now();
    options.onRead?.();
    if (sameReading(result.settings, before)) return true;
    // The list itself as it was, and only whether it is in force changed (its switch was written): what is staged for it stays, on the reading it will be saved against
    const sameRows = sameReading(result.settings, before, ["active", "switches", "revision"]);
    // Unasked, the new list is simply shown, unless something was being filled in here
    const lost = !sameRows && edited();
    if (!sameRows) dropDrafts();
    state = result.settings;
    render();
    if (!quiet || lost) ctx.toast(t("ctl.changed_since"), "warning");
    return false;
  };

  const write = async (feature: WriteFeature, label: string, body: string[], send: () => Promise<LanChangeResponse>) => {
    if (!await current()) return;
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
    dropDrafts();
    state = result.settings;
    readMs = ctx.now();
    options.onRead?.();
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
      field.addEventListener("input", () => { reservedIp = field.value.trim(); reservedTyped = true; validate(); });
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
        reservedTyped = true;
        render();
        root.querySelector<HTMLInputElement>("input[name=reservedIp]")?.focus();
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
    const toggle = h("input", { class: "toggle toggle-sm toggle-primary", attrs: { name: "enabled", type: "checkbox", role: "switch" } });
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
      drafts.sip = { enabled: toggle.checked, port: field.value, dirty: toggle.checked !== enabled || field.value !== String(port) };
      save.disabled = !/^[1-9]\d{0,4}$/.test(field.value) || Number(field.value) > 65535 ||
        (toggle.checked === enabled && Number(field.value) === port);
    };
    toggle.addEventListener("change", sync);
    field.addEventListener("input", sync);
    sync();
    rows.append(h("label", { class: "flex items-center gap-2 text-sm" }, h("span", { class: "flex-1" }, label), toggle),
      h("div", { class: "flex flex-wrap items-end gap-2" }, h("label", { class: "flex-1 min-w-32 block text-xs space-y-1" }, t("lan.sipPort"), field), save));
    return rows;
  };

  const contents = (data: LanSettings) => {
    const panel = { ctx, action, write, drafts, ...(options.inactive ? { inactive: options.inactive } : {}) };
    const known = options.active?.();
    switch (data.section) {
      case "dhcp": return dhcp(data);
      case "upnpMappings": return mappings(data);
      case "ipFilter": return ipPanel(panel, known === undefined ? data : { ...data, active: known });
      case "domainFilter": return domainPanel(panel, known === undefined ? data : { ...data, active: known });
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
    if (!alive) return;
    const offered = ctx.store.state.scheduler?.device?.lanSections ?? [];
    // The router offers this panel, so nothing back means a failed read. It is neither an empty list nor a missing feature.
    const missing = !section || !offered.includes(section) ? "dev.unavailable" : section === "upnpMappings" ? "lan.mappingUnread" : "lan.read";
    const ask = action("read", t("ctl.read_group"), read, "btn-ghost bg-base-content/5");
    // Readable but not writable: the settings still show, and this says why the buttons are missing
    const feature = section === "dhcp" ? "dhcpReservation" : section;
    const { scheduler } = ctx.store.state;
    const reason = !feature || !isWriteFeature(feature) || canWrite(scheduler, feature) ? null : writeReason(scheduler, feature);
    const why = reason && (reason === "disabled" ? "lan.writeOff" : reason === "insufficient" ? "lan.writeUnread" : "lan.writeNone");
    mount(fields, why && h("p", { class: "text-xs muted", data: { role: "write-off" } }, t(why)),
      !section ? h("div", { class: "flex flex-wrap items-center gap-2" }, h("span", { class: "flex-1 min-w-40 text-xs muted" }, t("lan.pick")), ask)
        : state === undefined ? h("span", { class: "loading loading-spinner loading-sm" }) : !state ? note(error || t(missing)) : contents(state));
    mount(root, fields);
  };
  const privacy = ctx.privacy.onChange(render);
  const language = ctx.tr.onChange(render);
  const dispose = () => {
    if (!alive) return;
    alive = false;
    request++;
    privacy(); language(); connection(); noLongerHeld();
    root.replaceChildren();
  };
  const connection = ctx.store.subscribe(["topology", "accessControl"], () => {
    if (alive && !currentRouter()) {
      dispose();
      options.onGone();
    }
  });
  root.dataset["lan"] = options.section;
  if (section) void read();
  else render();
  // The read every quarter of a minute: a panel that was read, drawn anew only when the router shows something else
  return { dispose, redraw: render, read, refresh: () => current(true).then(() => undefined) };
}
