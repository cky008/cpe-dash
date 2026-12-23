import type { LanChangeResponse, WriteFeature } from "../../../src/api-contract.ts";
import { accessHosts, normalizeMac } from "../../../src/access-state.ts";
import { ruleAddresses, IP_PROTOCOLS, type Forward, type DomainRule, type IpRule, type PortForwards, planForwards, readForward, readForwardChange, type DomainRules, readDomainChange, readDomainRule, type IpRules, type ListMode, readIpChange, readIpRule } from "../../../src/network-rules.ts";
import { canWrite } from "../core/device-access-view.ts";
import { displayValue } from "../core/privacy.ts";
import { narrowsAllowList, openToAll, reviewRules } from "../core/rule-review.ts";
import type { AppContext } from "./context.ts";
import { h, mount } from "./dom.ts";
import { deviceLabel } from "./sensitive.ts";

interface Draft<T> {
  mode?: ListMode;
  rows?: T[];
  /** Something is staged here that the router does not have yet. */
  dirty?: boolean;
  // A redraw can happen before the user finishes entering a valid rule.
  editing?: { index: number; value: () => T };
}

export interface LanPanel {
  drafts: { ip: Draft<IpRule>; domain: Draft<DomainRule>; port: Draft<Forward>; sip?: { enabled: boolean; port: string; dirty: boolean } };
  ctx: AppContext;
  action: (id: string, label: string, send: () => Promise<void>, style?: string) => HTMLButtonElement;
  write: (feature: WriteFeature, label: string, body: string[], send: () => Promise<LanChangeResponse>) => Promise<void>;
  /** What a list that is not in force says in place of the plain line. */
  inactive?: () => HTMLElement | undefined;
}

const muted = (text: string) => h("p", { class: "text-xs muted leading-relaxed" }, text);
const line = (...children: HTMLElement[]) => h("div", { class: "flex flex-wrap gap-2 items-center" }, ...children);
const textField = (name: string, value: string, maxLength: number) => h("input", {
  class: "input input-sm w-full min-w-0", attrs: { name, value, maxlength: String(maxLength), autocomplete: "off", spellcheck: "false" },
});
const field = (label: string, el: HTMLElement) => h("label", { class: "block text-xs space-y-1 min-w-0" }, h("span", { class: "block" }, label), el);
const select = (name: string, options: string[], value: string) => {
  const box = h("select", { class: "select select-sm w-full min-w-0", attrs: { name } }, ...options.map(s => h("option", { attrs: { value: s } }, s)));
  box.value = value;
  return box;
};
const button = (id: string, label: string, click: () => void, style = "btn-ghost") => h("button", {
  class: "btn btn-sm rounded-lg " + style, attrs: { type: "button" }, data: { action: id }, on: { click },
}, label);

/** Staging an edit is local. Only one explicit confirmation can select a different table. */
interface RuleEditor<T extends { enabled: boolean }> {
  feature: WriteFeature;
  heading?: string;
  removeOnly?: boolean;
  limit: number;
  mode: ListMode;
  allow: T[] | null;
  deny: T[];
  active: boolean | null;
  note: string;
  describe: (row: T) => string;
  risk?: (mode: ListMode, rows: T[]) => string;
  form: (row: T | undefined, mode: ListMode) => { view: HTMLElement; value: () => T };
  parse: (value: T) => T;
  prepare: (mode: ListMode, rows: T[]) => () => Promise<LanChangeResponse>;
}

function editor<T extends { enabled: boolean }>(panel: LanPanel, draft: Draft<T>, opts: RuleEditor<T>): HTMLElement {
  const { ctx } = panel;
  const { t } = ctx;
  const root = h("div", { class: "space-y-3" });
  const editable = canWrite(ctx.store.state.scheduler, opts.feature);
  const label = (m: ListMode) => opts.heading ?? t(m === "deny" ? "lan.deny" : "lan.allow");
  let mode = draft.mode ?? opts.mode;
  let rows = draft.rows ?? opts[mode]!.slice();
  const reset = (next: ListMode) => { mode = next; rows = opts[mode]!.slice(); draw(); };
  const error = () => ctx.toast(t(opts.feature === "portForward" ? "lan.badForward" : opts.feature === "domainFilter" ? "lan.domainInvalid" : "lan.invalid"), "error");
  const edit = (index: number) => {
    const cancel = button("cancel", t("common.cancel"), draw);
    if (ctx.privacy.isMasked("topology")) {
      // Keep revealed fields out of the document until the owner reveals them again.
      if (draft.editing) { mount(root, muted(t("lan.revealFirst")), cancel); return; }
      if (rows[index]) { ctx.toast(t("lan.revealFirst"), "warning"); return; }
    }
    const form = opts.form(draft.editing?.value() ?? rows[index], mode);
    draft.editing = { index, value: form.value };
    const stage = () => {
      try { rows[index] = opts.parse(form.value()); }
      catch { error(); return; }
      draw();
    };
    mount(root, form.view, line(button("stage", t("lan.draft"), stage, "btn-primary"), cancel));
    root.querySelector("input, select")?.scrollIntoView({ block: "nearest" });
  };
  const draw = () => {
    delete draft.editing;
    draft.mode = mode;
    draft.rows = rows;
    const dirty = JSON.stringify(rows) !== JSON.stringify(opts[mode]);
    const switching = mode !== opts.mode;
    draft.dirty = dirty || switching;
    const saveLabel = t(switching ? "lan.saveMode" : "lan.save");
    const risk = opts.risk?.(mode, rows) ?? t(mode === "allow" ? "lan.allowRisk" : "lan.denyRisk");
    const details = `${rows.length} / ${opts.limit} ${t("lan.count")}`;
    const tab = (m: ListMode) => {
      const b = button(m, label(m), () => reset(m), m === mode ? "btn-neutral" : "btn-ghost");
      b.setAttribute("aria-pressed", String(m === mode));
      b.disabled = dirty;
      return b;
    };
    mount(root, muted(opts.note), opts.active === true ? null : (opts.active === false && panel.inactive?.()) || h("p", { class: "text-xs text-warning" }, t(opts.active === false ? "lan.inactive" : "lan.unknown")),
      opts.allow && line(tab("deny"), tab("allow")), muted((opts.heading ?? t("lan.current") + " · " + label(opts.mode)) + " · " + details), muted(risk),
      switching && muted(t("lan.switchRisk")), !rows.length && muted(t("lan.empty")));
    rows.forEach((row, i) => {
      const toggle = () => { rows[i] = { ...row, enabled: !row.enabled }; draw(); };
      root.append(h("div", { class: "rounded-xl bg-base-200/50 p-3 space-y-2" },
        h("div", { class: "text-xs font-medium" }, t(row.enabled ? "lan.on" : "lan.offRule")),
        h("p", { class: "num text-sm whitespace-pre-wrap break-all" }, opts.describe(row)),
        editable && line(...opts.removeOnly ? [] : [button("edit", t("lan.edit"), () => edit(i)),
          button("toggle", t(row.enabled ? "lan.disable" : "lan.enable"), toggle)],
          button("remove", t("lan.remove"), () => { rows.splice(i, 1); draw(); }, "btn-ghost text-error"))));
    });
    if (!editable) return;
    const save = panel.action("save", saveLabel, async () => {
      let send: () => Promise<LanChangeResponse>;
      try { send = opts.prepare(mode, rows); }
      catch { error(); return; }
      const body = [label(mode) + " · " + details, risk];
      const review = reviewRules(opts[mode] ?? [], rows, switching);
      if (opts.active === true && review.startsNow) body.push(t("lan.immediate"));
      if (opts.active === true && narrowsAllowList(mode, review.removed, switching)) body.push(t("lan.allowCut"));
      for (const row of review.removed) body.push(t("lan.remove") + " · " + opts.describe(row));
      for (const { row, changed } of review.rows) {
        body.push(t(changed ? "lan.changed" : "lan.unchanged") + " · " + t(row.enabled ? "lan.on" : "lan.offRule") + " · " + opts.describe(row));
      }
      if (switching) body.push(t("lan.switchRisk"));
      if (opts.active === false) body.push(t("lan.inactive"));
      await panel.write(opts.feature, saveLabel, body, send);
    });
    save.disabled = !dirty && !switching;
    const add = button("add", t("lan.add"), () => edit(rows.length), "btn-outline");
    add.disabled = !!opts.removeOnly || rows.length >= opts.limit;
    const actions = line(add, save);
    if (dirty || switching) {
      root.append(muted(t("lan.pending")));
      actions.append(button("reset", t("lan.reset"), () => reset(opts.mode)));
    }
    root.append(actions);
  };
  if (editable && draft.editing) edit(draft.editing.index);
  else draw();
  return root;
}

function ruleDevices(ctx: AppContext) {
  const devices = accessHosts(ctx.store.state.topology?.hosts ?? []);
  const label = (mac: string) => deviceLabel(ctx, devices.get(mac)?.displayName ?? "", mac);
  return { devices, label };
}

function hostChoice(ctx: AppContext, fill: (ip: string, mac: string, label: string) => void, ipv6: boolean): HTMLElement {
  const { t, store } = ctx;
  const { label } = ruleDevices(ctx);
  const pick = select("host", [t("lan.choose")], t("lan.choose"));
  const hosts = (store.state.topology?.hosts ?? []).flatMap(host => {
    const mac = normalizeMac(host.macAddress);
    // A picked address must remain bound to a device through the write. Only typed
    // addresses are allowed to proceed without a MAC verification in the session.
    if (!host.active || !mac) return [];
    const addresses = ruleAddresses(host.ipv4Address, ipv6 ? host.ipv6Addresses : []);
    return addresses.map(ip => ({ mac, ip }));
  });
  hosts.forEach(({ mac, ip }, i) => {
    const value = displayValue("ip", ip, ctx.privacy.isMasked("topology"));
    pick.append(h("option", { attrs: { value: String(i) } }, label(mac) + " · " + value));
  });
  pick.addEventListener("change", () => {
    const selected = hosts[pick.selectedIndex - 1];
    if (selected) fill(selected.ip, selected.mac, pick.selectedOptions[0]?.textContent ?? "");
    pick.selectedIndex = 0;
  });
  return field(t("lan.choose"), pick);
}

export function ipPanel(panel: LanPanel, state: IpRules): HTMLElement {
  const { ctx } = panel;
  const { t } = ctx;
  if (state.hidden) return muted(t("lan.ipHidden"));
  const { label: device } = ruleDevices(ctx);
  const protocols = { both: "TCP/UDP", icmp: "ICMP", tcp: "TCP", udp: "UDP" };
  const format = (ip: string, ports: string) => (ip ? ctx.privacy.isMasked("topology") ? "••••" : ip : t("lan.any")) + (ports ? " · " + ports : "");
  return editor(panel, panel.drafts.ip, {
    ...state, feature: state.section, note: t("lan.ipNote"),
    describe: r => protocols[r.protocol] + (r.macAddress ? "\n" + device(r.macAddress) : "") + "\nLAN  " + format(r.lan, r.lanPorts) + "\nWAN  " + format(r.wan, r.wanPorts),
    form: row => {
      const protocol = select("protocol", IP_PROTOCOLS.map(p => protocols[p]), protocols[row?.protocol ?? "both"]);
      const lan = textField("lan", row?.lan ?? "", 48);
      const wan = textField("wan", row?.wan ?? "", 48);
      const local = textField("lanPorts", row?.lanPorts ?? "", 11);
      const remote = textField("wanPorts", row?.wanPorts ?? "", 11);
      let macAddress = row?.macAddress ?? "";
      let chosen = "";
      lan.addEventListener("input", () => { chosen = macAddress = lan.placeholder = ""; });
      const choose = hostChoice(ctx, (ip, mac, label) => {
        chosen = ip;
        macAddress = mac;
        lan.value = ctx.privacy.isMasked("topology") ? "" : ip;
        lan.placeholder = label;
      }, state.ipv6);
      const ports = () => { local.disabled = remote.disabled = protocol.value === "ICMP"; };
      protocol.addEventListener("change", ports);
      ports();
      const help = [t("lan.wild"), state.oneSide && t("lan.one"), state.ranges && t("lan.ranges"), state.ipv6 && t("lan.v6")].filter(Boolean).join(" ");
      const view = h("div", { class: "space-y-3" }, muted(help), choose, field(t("lan.protocol"), protocol),
        field(t("lan.lanIp"), lan), field(t("lan.lanPorts"), local), field(t("lan.wanIp"), wan), field(t("lan.wanPorts"), remote));
      return { view, value: () => ({ protocol: IP_PROTOCOLS[protocol.selectedIndex]!, enabled: row?.enabled ?? true,
        lan: chosen || lan.value, wan: wan.value, macAddress, lanPorts: local.value, wanPorts: remote.value }) };
    },
    parse: r => readIpRule({ ...r, lan: r.lan.trim(), wan: r.wan.trim(), lanPorts: r.protocol === "icmp" ? "" : r.lanPorts.trim(), wanPorts: r.protocol === "icmp" ? "" : r.wanPorts.trim() }),
    prepare: (mode, rules) => {
      const { revision } = state;
      readIpChange({ revision, mode, rules });
      return () => ctx.api.ipFilter({ mode, rules, revision, confirm: true });
    },
  });
}

export function domainPanel(panel: LanPanel, state: DomainRules): HTMLElement {
  const { ctx } = panel;
  const { t } = ctx;
  if (state.hidden) return muted(t("lan.domainHidden"));
  const masked = ctx.privacy.isMasked("topology");
  const { devices, label } = ruleDevices(ctx);
  return editor(panel, panel.drafts.domain, {
    ...state, feature: state.section, note: t("lan.domainNote"),
    risk: (mode, rows) => [t(mode === "allow" ? "lan.domainRisk" : "lan.domainBlock"),
      mode === "allow" && state.fuzzyAllow && t("lan.fuzzy"), rows.some(r => r.enabled && !r.macAddresses.length) && t("lan.global")].filter(Boolean).join(" "),
    describe: row => (masked ? "••••" : row.domain) + "\n" + (row.macAddresses.map(label).join("\n") || t("lan.allDevices")),
    form: (row, mode) => {
      const domain = textField("domain", row?.domain ?? "", 253);
      const view = h("div", { class: "space-y-3" }, muted(t("lan.domainNote")), field(t("lan.domain"), domain));
      const selected = new Set(row?.macAddresses ?? []);
      if (state.perDevice[mode]) {
        const choices = h("fieldset", { class: "space-y-1" }, h("legend", { class: "font-medium" }, t("lan.devices")),
          muted(t("lan.domainAll")), muted(t("lan.limits") + " · " + state.perRule + " / " + state.total));
        for (const mac of new Set([...selected, ...devices.keys()])) {
          const check = h("input", { class: "checkbox checkbox-sm", attrs: { type: "checkbox", name: "target" } });
          check.checked = selected.has(mac);
          check.addEventListener("change", () => { if (check.checked) selected.add(mac); else selected.delete(mac); });
          choices.append(h("label", { class: "flex items-center gap-2 py-1 cursor-pointer" }, check, h("span", { class: "text-xs break-all" }, label(mac))));
        }
        view.append(choices);
      } else view.append(muted(t("lan.allDevices")));
      return { view, value: () => ({ enabled: row?.enabled ?? true, domain: domain.value, macAddresses: [...selected] }) };
    },
    parse: r => readDomainRule({ ...r, domain: r.domain.trim() }),
    prepare: (mode, rules) => {
      const { revision } = state;
      readDomainChange({ revision, mode, rules });
      return () => ctx.api.domainFilter({ mode, rules, revision, confirm: true });
    },
  });
}

export function portPanel(panel: LanPanel, state: PortForwards): HTMLElement {
  const { ctx } = panel;
  const { t } = ctx;
  const reserved = state.excluded ? t("lan.reserved") + " · " + (state.excluded.join(", ") || t("lan.none")) : t("lan.noReserved");
  const wan = state.privateWan === null ? t("lan.unknownWan") : state.privateWan ? t("lan.privateWan") : "";
  const masked = ctx.privacy.isMasked("topology");
  const { label: device } = ruleDevices(ctx);
  const ip = (value: string) => displayValue("ip", value, masked);
  const names = { tcp: "TCP", udp: "UDP", both: "TCP/UDP" };
  const editorView = editor(panel, panel.drafts.port, {
    feature: state.section, heading: t("lan.portForward"), limit: state.limit, mode: "deny", deny: state.rules, allow: null,
    active: true, removeOnly: !state.excluded, note: reserved, risk: (_mode, rows) => t("lan.expose") + (openToAll(rows) ? " " + t("lan.openAll") : ""),
    describe: row => (masked ? "••••" : row.name) + " · " + names[row.protocol] + "\n" +
      (row.remote ? ip(row.remote) : t("lan.allSources")) + " · WAN " + row.wanPorts + " → " + ip(row.lan) + " · " + row.lanPorts + (row.macAddress ? "\n" + device(row.macAddress) : ""),
    form: row => {
      const name = textField("name", row?.name ?? "", 128);
      const protocol = select("protocol", Object.values(names), names[row?.protocol ?? "tcp"]);
      const source = textField("remote", row?.remote ?? "", 15);
      const lan = textField("lan", row?.lan ?? "", 15);
      const from = textField("wanPorts", row?.wanPorts ?? "", 11);
      const to = textField("lanPorts", row?.lanPorts ?? "", 11);
      let macAddress = row?.macAddress ?? "";
      let chosen = "";
      lan.addEventListener("input", () => { chosen = macAddress = lan.placeholder = ""; });
      const choose = hostChoice(ctx, (address, mac, label) => {
        chosen = address;
        macAddress = mac;
        lan.value = masked ? "" : address;
        lan.placeholder = label;
      }, false);
      const view = h("div", { class: "space-y-3" }, muted(t("lan.forwardHint")), muted(reserved), field(t("lan.service"), name),
        field(t("lan.protocol"), protocol), field(t("lan.remote"), source), field(t("lan.wanPorts"), from), choose,
        field(t("lan.lanIp"), lan), field(t("lan.lanPorts"), to));
      return { view, value: () => ({ name: name.value, enabled: row?.enabled ?? false, protocol: (Object.keys(names) as Forward["protocol"][])[protocol.selectedIndex]!,
        lan: chosen || lan.value, remote: source.value, macAddress, wanPorts: from.value, lanPorts: to.value }) };
    },
    parse: r => readForward({ ...r, name: r.name.trim(), lan: r.lan.trim(), remote: r.remote.trim(), wanPorts: r.wanPorts.trim(), lanPorts: r.lanPorts.trim() }),
    prepare: (_mode, rules) => {
      const { revision } = state;
      planForwards(state, readForwardChange({ revision, rules }));
      return () => ctx.api.portForward({ revision, rules, confirm: true });
    },
  });
  return h("div", { class: "space-y-3" }, wan && h("p", { class: "text-sm text-warning font-medium" }, wan), editorView);
}
