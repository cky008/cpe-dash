import { accessHosts, routerLabel } from "../../../src/access-state.ts";
import type { AccessScheduleResponse } from "../../../src/api-contract.ts";
import { cleanDeviceName, findTimeRuleConflicts, normalizeMac } from "../../../src/access-plan.ts";
import { type AccessLayer, type AccessPlan, type AccessTiming, checkScheduledList, nativeWindow, ownsAccess } from "../../../src/access-schedule.ts";
import { canWrite, unconfirmedWrite } from "../core/device-access-view.ts";
import { dayNames, formatWeekMask, hostLink, sameScheduleTarget, scheduleTargets } from "../core/access-view.ts";
import { accessTrail, listRestricts, partReadAt, planSince, routerWatch } from "../core/access-evidence.ts";
import { type MessageParams, interpolate } from "../core/i18n.ts";
import { deviceLines, stamp } from "./access-progress.ts";
import { sameRouter, type AppContext } from "./context.ts";
import { byId, h, icon, modalBackdrop, mount } from "./dom.ts";
import { deviceLabel } from "./sensitive.ts";

type Job = AccessScheduleResponse["jobs"][number];
type Text = keyof AppContext["words"]["schedule"];
const kinds = ["pause", "grant", "bedtime", "online"] as const;

export function openSchedules(ctx: AppContext): void {
  const dialog = byId<HTMLDialogElement>("scheduleDialog");
  if (dialog.open) return;
  const t = (key: Text, params?: MessageParams) => interpolate(ctx.tr.template(ctx.words.schedule, key, params), params);
  const title = () => ctx.t("topo.schedules");
  const current = () => !closed && dialog.open;
  let jobs: Job[] | null = null;
  // The daemon drops a finished plan. Keep it here while the dialog is open, to say what is known of its cleanup.
  let ended: { job: Job; read: boolean; restoredAtMs: number | null }[] = [];
  const accept = (next: Job[], forgotten?: string): void => {
    const gone = (jobs ?? []).filter(job => job.id !== forgotten && ownsAccess(job) && (job.applied || job.pending) && !next.some(n => n.id === job.id));
    ended = [...gone.map(job => ({ job, read: false, restoredAtMs: null })), ...ended].slice(0, 3);
    jobs = next;
  };
  let kind: AccessTiming["kind"] = "pause";
  let minutes = 60;
  let weekMask = "1111111";
  let startTime = "22:00";
  let endTime = "07:00";
  let layer: AccessLayer = "firewall";
  let mac = "";
  let busy = false;
  let error = "";
  let closed = false;
  const label = (name: string, address: string) => deviceLabel(ctx, name, address);
  const schedule = (timing: AccessTiming) => "minutes" in timing ? t("duration", { n: timing.minutes })
    : formatWeekMask(timing.weekMask, ctx.tr.locale) + " · " + timing.startTime + "–" + timing.endTime +
      (timing.endTime < timing.startTime ? ctx.words.access.overnight_marker : "");
  const changeText = (plan: AccessPlan) => {
    const grant = plan.timing.kind === "grant";
    return t(plan.layer) + " · " + (plan.policy === "deny" ? t(grant ? "del_deny" : "add_deny") : t(grant ? "add_allow" : "del_allow"));
  };

  const run = async (action: () => Promise<void>): Promise<void> => {
    if (busy || closed) return;
    busy = true;
    error = "";
    render();
    try { await action(); }
    catch (err) { error = ctx.describeError(err); }
    finally { busy = false; render(); }
  };
  const button = (key: string, text: string, task: () => Promise<void>, primary = false) => {
    const el = h("button", { class: "btn btn-sm rounded-lg " + (primary ? "btn-primary" : "btn-ghost"), data: { schedule: key },
      attrs: { type: "button" }, on: { click: () => void run(task) } }, text);
    el.disabled = busy;
    return el;
  };
  const readLists = async (fresh = false): Promise<void> => {
    const currentRouter = sameRouter(ctx, fresh ? "accessControl" : "accessReply");
    const before = ctx.store.state;
    const res = fresh ? await ctx.api.refreshAccessControl() : await ctx.api.accessControl();
    if (closed || !currentRouter(res.accessControl)) return;
    // Lists read before a plan ended cannot show that it was undone
    for (const entry of ended) entry.read = true;
    ctx.store.loadAccess(before, res);
  };
  const read = async (fresh = false): Promise<void> => {
    const currentRouter = sameRouter(ctx);
    const result = await ctx.api.accessSchedules();
    if (closed || !currentRouter()) return;
    accept(result.jobs);
    if (fresh) {
      const current = sameRouter(ctx, "topology");
      const { topology } = await ctx.api.refreshTopology();
      if (closed || !current(topology)) return;
      ctx.store.update({ topology }, ["topology"]);
    }
    if (!closed) await readLists(fresh);
  };
  const jobCard = (job: Job) => {
    const { timing, issue, applied, pending, ending } = job;
    const host = issue === "connection" ? undefined : accessHosts(ctx.store.state.topology?.hosts ?? []).get(job.macAddress);
    const name = label(host?.displayName || job.name, job.macAddress);
    const summary = t(timing.kind) + " · " + schedule(timing);
    const status = issue ? t("review") + " · " + t(issue) : t(ending ? "ending" : pending ? "pending" : applied ? "running" : "waiting");
    const end = async (action: "cancel" | "forget") => {
      const currentRouter = sameRouter(ctx);
      const forget = action === "forget";
      const body = [name, summary, changeText(job), t(forget ? "leave" : "restore")];
      if (forget && (pending || issue)) body.push(t("leave_check"));
      else if (forget && applied) body.push(t(timing.kind === "grant" ? "leave_grant" : "leave_pause"));
      if (!await ctx.confirm({ title: t(action), body,
        confirmLabel: t(action), tone: forget ? "error" : "warning" }) || closed) return;
      const result = await ctx.api.changeAccessSchedule({ action, id: job.id });
      if (closed || !currentRouter()) return;
      accept(result.jobs, forget ? job.id : undefined);
      if (!forget && !closed) await readLists();
    };
    return h("article", { class: "rounded-xl bg-base-200/60 p-3 space-y-1 text-sm break-words" },
      h("div", { class: "font-semibold" }, name),
      h("div", {}, summary), h("div", {}, changeText(job)),
      h("p", { class: "text-xs muted" }, t(`rule_${timing.kind}`)),
      "minutes" in timing && !ending ? h("p", { class: "text-xs muted" }, t(issue ? "scheduled_end" : "until", { time: stamp(ctx, job.createdAt + timing.minutes * 60_000) })) : null,
      h("p", { class: issue ? "text-warning" : "text-primary" }, status),
      issue !== "connection" && applied && !ending ? deviceLines(ctx, job.macAddress, { sinceMs: planSince(job) }) : null,
      h("div", { class: "flex flex-wrap justify-end gap-1" }, button("forget", t("forget"), () => end("forget")),
        issue === "connection" && (applied || pending) ? null : button("cancel", t("cancel"), () => end("cancel"), true)));
  };

  /** Whether the list went back is read from the list. That the device came back, or where, is another matter. */
  const endedCard = (entry: (typeof ended)[number]) => {
    const { job } = entry;
    const { accessControl: ac, topology } = ctx.store.state;
    const grant = job.timing.kind === "grant";
    if (ac && entry.read && entry.restoredAtMs === null && listRestricts(ac, job.layer, job.macAddress) === grant) entry.restoredAtMs = partReadAt(ac, job.layer);
    const at = entry.restoredAtMs;
    const host = accessHosts(topology?.hosts ?? []).get(job.macAddress);
    return h("article", { class: "rounded-xl bg-base-200/60 p-3 space-y-1 text-sm break-words", data: { ended: at === null ? "check" : "restored" } },
      h("div", { class: "font-semibold" }, label(host?.displayName || job.name, job.macAddress)),
      h("div", {}, t(job.timing.kind) + " · " + schedule(job.timing)),
      h("p", { class: at === null ? "text-warning" : "" }, at === null ? t("ended_check") : t("ended", { time: stamp(ctx, at) })),
      at === null ? null : deviceLines(ctx, job.macAddress, { sinceMs: at, ...(job.layer === "wifi" && !grant ? { restored: { before: accessTrail.place(ac?.routerRevision, job.macAddress) } } : {}) }));
  };

  const select = (key: string, name: string, value: string, options: string[][], update: (value: string) => void) => {
    const el = h("select", { class: "select select-sm w-full min-w-0", attrs: { "aria-label": name }, data: { schedule: key } },
      ...options.map(([v = "", text]) => h("option", { attrs: { value: v } }, text)));
    el.value = value;
    el.addEventListener("change", () => { update(el.value); render(); });
    return field(name, el);
  };
  const field = (name: string, el: HTMLElement) => h("label", { class: "block space-y-1 min-w-0" }, h("span", { class: "text-xs muted" }, name), el);
  const input = (key: string, name: string, value: string, update: (v: string) => void, number = false) => {
    const el = h("input", { class: "input input-sm w-full min-w-0", data: { schedule: key }, attrs: {
      "aria-label": name, value, ...(number ? { type: "number", min: "1", max: "1440", step: "1" } : { type: "time" }),
    } });
    el.addEventListener("change", () => { update(el.value); render(); });
    return field(name, el);
  };
  const week = () => {
    const a = ctx.words.access;
    return h("div", { class: "space-y-2" },
      h("div", { class: "text-xs muted" }, a.days),
      h("div", { class: "flex flex-wrap gap-1" }, ...dayNames(ctx.tr.locale).map((day, i) => {
        const on = weekMask[i] === "1";
        return h("button", { class: "btn btn-xs rounded-xl " + (on ? "btn-primary" : "btn-ghost"),
          attrs: { type: "button", "aria-pressed": String(on) }, data: { schedule: "day-" + i },
          on: { click: () => { weekMask = weekMask.slice(0, i) + (on ? "0" : "1") + weekMask.slice(i + 1); render(); } } }, day);
      })),
      h("div", { class: "grid grid-cols-2 gap-3" }, input("start", a.start, startTime, v => startTime = v), input("end", a.end, endTime, v => endTime = v)),
      startTime > endTime ? h("p", { class: "text-xs muted" }, a.overnight) : null);
  };

  const candidates = () => scheduleTargets(ctx.store.state.topology?.hosts ?? [], ctx.store.state.accessGuard);
  const editor = () => {
    const { scheduler, topology, accessControl: ac, accessGuard: guard } = ctx.store.state;
    const a = ctx.words.access;
    if (!ac || !topology || !guard) return h("p", { class: "text-sm muted" }, t("missing"));
    const hosts = candidates();
    const target = hosts.get(mac);
    if (!target) mac = "";
    const name = cleanDeviceName(routerLabel(target));
    const timing: AccessTiming = kind === "pause" || kind === "grant" ? { kind, minutes } : { kind, weekMask, startTime, endTime };
    const native = ac.timeRules.supported ? nativeWindow(timing) : null;
    const rule = native && { ...native, name, macAddress: mac, enabled: true };
    const { wifiMacFilter: wifi, firewallMacFilter: fw } = ac;
    const available: AccessLayer[] = [];
    if (fw?.mainSwitch && fw.macFilterSwitch && canWrite(scheduler, "firewallMacFilter")) available.push("firewall");
    if (target?.medium.startsWith("WIFI_") && !ac.wifiUnavailable && wifi.enabled && canWrite(scheduler, "accessControl")) available.push("wifi");
    if (available[0] && !available.includes(layer)) layer = available[0];
    const plan: AccessPlan = { timing, layer, policy: layer === "wifi" ? wifi.policy : fw?.policy ?? "deny", macAddress: mac };
    const lines: string[] = [];
    let problem = "";
    if (jobs?.some(j => ownsAccess(j) && j.macAddress === mac)) problem = t("one");
    else if ("minutes" in timing ? !Number.isInteger(minutes) || minutes < 1 || minutes > 1440
      : !weekMask.includes("1") || !startTime || !endTime || startTime === endTime) problem = "minutes" in timing ? t("minutes") : t("invalid");
    else if (rule) {
      if (!canWrite(scheduler, "accessControl")) problem = t("no_write");
      else if (ac.timeRules.rules.length >= ac.timeRules.maxRules) problem = ctx.words.accessErrors.RULES_FULL;
      else {
        const clashes = findTimeRuleConflicts(ac.timeRules.rules, rule);
        if (clashes.length) {
          const list = clashes.map(r => formatWeekMask(r.weekMask, ctx.tr.locale) + " " + r.startTime + "–" + r.endTime +
            (r.endTime < r.startTime ? a.overnight_marker : "")).join(a.conflict_separator);
          problem = interpolate(a.conflict, { list });
        } else if (ac.timeRules.rules.some(r => r.enabled && r.devices.some(d => normalizeMac(d.macAddress) === mac))) problem = t("check");
      }
      lines.push(t("native", { days: formatWeekMask(rule.weekMask, ctx.tr.locale), range: rule.startTime + "–" + rule.endTime }));
      lines.push(t("review_active"));
    } else if (target) {
      if (!available.length) problem = t("no_list");
      else {
        try {
          const { blocked } = checkScheduledList(ac, plan, topology.hosts);
          if (blocked !== (kind === "grant")) problem = t(blocked ? "already" : "need_block");
        } catch { problem = t("check"); }
        lines.push(changeText(plan));
        lines.push(t(`rule_${timing.kind}`));
        lines.push("minutes" in timing ? t("until", { time: stamp(ctx, ctx.now() + minutes * 60_000) }) : t("clock"));
        lines.push(t("daemon"));
        if (native === null && kind !== "pause" && kind !== "grant" && ac.timeRules.supported) lines.push(t("not_native"));
        // A grant lifts the restriction first
        if (layer === "firewall" && kind !== "grant") lines.push(a.fw_warn);
        if (layer === "wifi" && hostLink(target) === "mesh-wifi") lines.push(a.mesh_note);
      }
    }
    const save = button("save", a.save, async () => {
      const currentRouter = sameRouter(ctx, rule ? "accessReply" : undefined);
      const body = [label(target?.displayName ?? "", mac), t(kind) + " · " + schedule(timing), ...lines];
      if (unconfirmedWrite(scheduler, [rule || layer === "wifi" ? "accessControl" : "firewallMacFilter"])) body.push(ctx.t("ctl.experimental_note"));
      if (!await ctx.confirm({ title: title(), body, confirmLabel: a.save, tone: "warning" }) || closed) return;
      const latest = candidates().get(mac);
      if (mac !== plan.macAddress || !sameScheduleTarget(target, latest) ||
          (!rule && plan.layer === "wifi" && !latest?.medium.startsWith("WIFI_"))) {
        mac = "";
        error = ctx.t("topo.name_stale");
        return;
      }
      if (rule) {
        const res = await ctx.api.timeRule({ action: "create", expectedRouter: ac.routerRevision, expectedRevision: ac.timeRules.revision, rule, confirm: true });
        if (!currentRouter(res.accessControl)) return;
        if (res.accessControl) ctx.store.update({ accessControl: res.accessControl }, ["accessControl"]);
        if (res.verified === false) { error = a.fw_unverified; return; }
        ctx.toast(a.rule_done, "success");
        if (!closed) dialog.close();
      } else {
        accessTrail.saw(ctx.store.state.topology, mac);
        const result = await ctx.api.changeAccessSchedule({ action: "create", expectedRouter: ac.routerRevision, ...plan });
        if (closed || !currentRouter()) return;
        accept(result.jobs);
        mac = "";
        if (!closed) await readLists();
      }
    }, true);
    save.disabled ||= !target || !!problem || !jobs;
    const fields = h("fieldset", { class: "min-w-0 space-y-3" }, h("legend", { class: "font-semibold" }, t("new_plan")),
      select("device", a.device, mac, [["", a.pick_device], ...[...hosts].map(([address, h]) => [address, label(h.displayName, address)])],
        value => { mac = value; layer = "firewall"; }),
      select("kind", t("when"), kind, kinds.map(k => [k, t(k)]), value => {
        kind = kinds.find(k => k === value) ?? "pause";
        if (kind === "online" || kind === "bedtime") [startTime, endTime] = kind === "online" ? ["07:00", "22:00"] : ["22:00", "07:00"];
      }),
      "minutes" in timing ? input("minutes", t("minutes"), minutes ? String(minutes) : "", v => minutes = Number(v), true) : week(),
      !native && target && available.length ? select("layer", t("layer"), layer, available.map(l => [l, t(l) + " · " +
        ((l === "wifi" ? wifi.policy : fw?.policy) === "allow" ? a.fw_allow : a.fw_deny)]), v => layer = v === "wifi" ? "wifi" : "firewall") : null,
      problem ? h("p", { class: "text-sm text-warning", attrs: { role: "status" } }, problem) :
        lines.length ? h("div", { class: "space-y-1 rounded-xl bg-primary/5 p-3 text-xs", data: { schedule: native ? "native" : "local" },
          attrs: { "aria-live": "polite" } }, ...lines.map((l, i) => h("p", { class: i ? "muted" : "font-semibold text-primary" }, l))) : null,
      h("div", { class: "flex justify-end" }, save));
    fields.disabled = busy;
    return fields;
  };
  function render(): void {
    if (closed) return;
    const a = ctx.words.access;
    mount(dialog,
      h("div", { class: "modal-box w-full sm:max-w-md p-0 flex flex-col" },
        h("div", { class: "flex items-center px-5 pt-4 pb-3 gap-1 border-b border-base-content/10" },
          h("h3", { class: "serif font-bold text-lg mr-auto", attrs: { id: "scheduleTitle" } }, title()),
          button("refresh", a.refresh, () => read(true)),
          h("form", { attrs: { method: "dialog" } }, h("button", { class: "btn btn-ghost btn-sm btn-circle", attrs: { "aria-label": ctx.t("common.close") } }, icon("x")))),
        h("div", { class: "space-y-4 overflow-y-auto p-5", data: { keepScroll: "true" } },
          error ? h("p", { class: "text-sm text-error break-words", attrs: { role: "alert" } }, error) : null,
          jobs ? h("section", { class: "space-y-2" }, h("h4", { class: "font-semibold" }, t("saved")),
            jobs.length ? null : h("p", { class: "text-sm muted" }, t("empty")), ...jobs.map(jobCard)) : null,
          ended.length ? h("section", { class: "space-y-2" }, h("h4", { class: "font-semibold" }, t("finished")), ...ended.map(endedCard)) : null,
          jobs ? editor() : busy ? h("p", {}, a.loading) : null)),
      modalBackdrop(ctx.t("common.close")));
  }
  // Only the daemon's local records while this dialog is open. An expiry should
  // disappear here even when nobody presses Refresh. Never poll the router.
  let checked = ctx.now();
  let checking = false;
  const onTick = () => {
    if (!current() || !jobs?.length || busy || checking || ctx.now() - checked < 15_000) return;
    const before = jobs;
    checked = ctx.now();
    checking = true;
    void ctx.api.accessSchedules().then(async res => {
      if (!current() || busy || jobs !== before || JSON.stringify(res.jobs) === JSON.stringify(before)) return;
      accept(res.jobs);
      render();
      await readLists();
    }).catch(() => undefined).finally(() => { checking = false; });
  };
  let router = ctx.store.state.accessControl?.routerRevision;
  const isOther = routerWatch(router);
  const onLists = ctx.store.subscribe(["topology", "accessControl"], () => {
    const next = ctx.store.state.accessControl?.routerRevision;
    // A disappearance during confirmation invalidates the choice even if the device returns.
    // A change of router empties the lists first, so the two are never seen side by side.
    if (isOther(next)) ended = [];
    if (next !== router || (mac && !candidates().has(mac))) mac = "";
    router = next;
    if (!busy) render();
  });
  const cleanups = [ctx.tr.onChange(render), ctx.privacy.onChange(render), ctx.onTick(onTick), onLists];
  dialog.addEventListener("close", () => {
    closed = true;
    for (const cleanup of cleanups) cleanup();
    if (!dialog.open) dialog.replaceChildren();
  }, { once: true });
  void run(() => read());
  dialog.showModal();
}
