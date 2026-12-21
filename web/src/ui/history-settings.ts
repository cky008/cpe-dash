import type { ConsoleSettingsResponse } from "../../../src/api-contract.ts";
import {
  HISTORY_CATEGORIES, HISTORY_DURATIONS, HISTORY_MIN, HISTORY_PRESETS, type DurationKey,
  type HistoryCategory, type HistoryChange, type HistorySettings, historyEstimate, historyLimits, historyPreset, removesHistory,
} from "../../../src/history-retention.ts";
import { formatBytes, joinScaled } from "../core/format.ts";
import type { MessageParams } from "../core/i18n.ts";
import type { SettingsTextKey } from "../i18n/settings.ts";
import type { AppContext } from "./context.ts";
import { fieldError, h } from "./dom.ts";

type Text = (key: SettingsTextKey, params?: MessageParams) => string;

export function historyEditor(ctx: AppContext, t: Text, updated: (s: ConsoleSettingsResponse) => void, redraw: () => void) {
  let draft: HistoryChange | null = null;
  let busy = false;
  let custom = false;
  const reset = () => { draft = null; custom = false; };
  const changed = () => !!draft && (draft.forget.length > 0 || JSON.stringify(draft.policy) !== JSON.stringify(draft.original));

  const save = async (change: HistoryChange): Promise<boolean> => {
    let reviewId: string | undefined;
    if (removesHistory(change)) {
      const review = await ctx.api.consoleHistoryPreview(change);
      const { curves, hours, days, devicePeriods, cellPeriods, devices, cells, categories } = review.removal;
      const ok = await ctx.confirm({
        title: t("history_confirm"), tone: "error", confirmLabel: t("history_remove"),
        body: [
          t("history_drop_curves", { ...curves }),
          t("history_drop_records", { hours, days, devicePeriods, cellPeriods, devices, cells }),
          ...change.forget.map(k => t("history_drop_category", { label: t(`history_${k}`), count: categories[k] ?? 0 })),
          t("history_irreversible"),
        ],
      });
      if (!ok) return false;
      reviewId = review.reviewId;
    }
    const next = await ctx.api.consoleHistory(change, reviewId);
    updated(next);
    if (ctx.store.state.sse.state !== "live") {
      if (change.forget.includes("traffic")) ctx.store.update({ live: [] }, ["history", "live"]);
      else ctx.store.update({}, ["history"]);
    }
    reset();
    ctx.toast(t("switch_saved"), "success");
    return true;
  };

  function view(settings: HistorySettings): HTMLElement {
    const { policy: original, demo } = settings;
    const change = draft ??= { original, policy: { ...original, categories: { ...original.categories } }, forget: [] };
    const { policy, forget } = change;
    const max = historyLimits(demo);
    const root = h("div", { class: "space-y-4" });
    const panel = h("fieldset", { class: "space-y-4 min-w-0" });
    const estimate = h("strong", { class: "font-mono text-primary", data: { history: "estimate" }, attrs: { "aria-live": "polite" } });
    const warning = h("p", { class: "text-xs text-warning" }, t("history_short"));
    const extend = h("p", { class: "text-xs muted" }, t("history_extend"));
    const submit = h("button", { class: "btn btn-sm btn-primary", attrs: { type: "button" }, data: { history: "save" } }, t("history_save"));
    const lengths = new Map<DurationKey, HTMLInputElement>();
    const validate: (() => void)[] = [];
    const presets = [...HISTORY_PRESETS, "custom"] as const;
    const buttons = presets.map(k => {
      const b = h("button", { attrs: { type: "button" }, data: { historyPreset: k } }, t(`history_${k}`));
      b.onclick = () => {
        custom = k === "custom";
        if (k === "custom") {
          [...lengths.values()].find(box => !box.disabled)?.focus();
        } else {
          const values = historyPreset(k, demo);
          for (const [key, box] of lengths) box.value = String(policy[key] = values[key]);
        }
        refresh();
      };
      return b;
    });
    function refresh(): void {
      const preset = custom ? "custom" : HISTORY_PRESETS.find(k => {
        const p = historyPreset(k, demo);
        return HISTORY_DURATIONS.every(key => p[key] === policy[key]);
      }) ?? "custom";
      buttons.forEach((b, i) => {
        const active = presets[i] === preset;
        b.className = `btn btn-sm ${active ? "btn-primary" : "btn-ghost"}`;
        b.setAttribute("aria-pressed", String(active));
      });
      for (const check of validate) check();
      const valid = [...lengths.values()].every(box => box.validity.valid);
      estimate.textContent = valid ? joinScaled(formatBytes(historyEstimate(policy, demo).bytes)) : "—";
      submit.disabled = busy || !valid || !changed();
      warning.hidden = !valid || (policy.hourMonths >= 12 && (!policy.categories.devices || policy.deviceMonths >= 12) &&
        (!policy.categories.cells || policy.cellMonths >= 12));
      extend.hidden = !HISTORY_DURATIONS.some(k => policy[k] > change.original[k]);
      panel.disabled = busy;
    }

    function duration(key: DurationKey): HTMLElement {
      const min = HISTORY_MIN[key];
      const label = t(`history_${key}`);
      const attrs = { type: "number", min: String(min), max: String(max[key]), required: "", "aria-label": label };
      const box = h("input", { class: "input input-sm w-20 font-mono", attrs, data: { historyDuration: key } });
      box.disabled = min === max[key];
      box.value = String(policy[key]);
      lengths.set(key, box);
      const error = fieldError(box, `history-${key}-error`);
      validate.push(() => error.say(box.validity.valid ? null : t("number_range", { min, max: max[key] })));
      box.oninput = () => {
        policy[key] = box.valueAsNumber;
        custom = true;
        refresh();
      };
      return h("div", { class: "rounded-lg bg-base-200/50 p-2" },
        h("label", { class: "flex items-center justify-between gap-2" },
          h("span", { class: "text-xs" }, label, h("small", { class: "block faint" }, min === max[key] ? String(min) : `${min}–${max[key]}`)), box),
        error.node);
    }

    function category(key: HistoryCategory): HTMLElement {
      const label = t(`history_${key}`);
      const record = h("input", { class: "toggle toggle-sm toggle-primary shrink-0", attrs: { type: "checkbox", "aria-label": label }, data: { historyCategory: key } });
      const erase = h("input", { class: "checkbox checkbox-xs checkbox-error", attrs: { type: "checkbox", "aria-label": t("history_clear_named", { label }) }, data: { historyForget: key } });
      const clear = h("label", { class: "flex gap-2 items-center text-xs text-error mt-2" }, erase, t("history_clear"));
      record.checked = clear.hidden = policy.categories[key];
      erase.checked = forget.includes(key);
      const toggleErase = () => {
        const index = forget.indexOf(key);
        if (erase.checked && index < 0) forget.push(key);
        else if (!erase.checked && index >= 0) forget.splice(index, 1);
        refresh();
      };
      erase.onchange = toggleErase;
      record.onchange = () => {
        clear.hidden = policy.categories[key] = record.checked;
        erase.checked = false;
        toggleErase();
      };
      return h("div", { class: "p-2" },
        h("label", { class: "flex items-start gap-2 cursor-pointer" }, record,
          h("span", {}, label, h("span", { class: "block text-xs muted" }, t(`history_note_${key}`)))),
        clear);
    }

    submit.onclick = async () => {
      if (busy || submit.disabled) return;
      busy = true;
      refresh();
      let done = false;
      try { done = await save(change); }
      catch (err) { ctx.toast(ctx.describeError(err), "error"); }
      finally {
        busy = false;
        if (done || !root.isConnected) redraw();
        else refresh();
      }
    };
    panel.append(
      h("div", { class: "flex flex-wrap items-center justify-between gap-2" },
        h("div", { class: "flex flex-wrap gap-1" }, ...buttons),
        h("span", { class: "text-xs" }, t("history_estimate"), " ", estimate)),
      h("p", { class: "text-xs muted" }, t(demo ? "history_demo" : "history_hint", { size: joinScaled(formatBytes(max.maxBytes)) })),
      h("div", { class: "grid grid-cols-1 @[24rem]:grid-cols-2 @[42rem]:grid-cols-3 gap-2" }, ...HISTORY_DURATIONS.map(duration)),
      warning, extend,
      h("div", {}, h("h4", { class: "font-semibold" }, t("history_record")), h("p", { class: "text-xs muted" }, t("history_private"))),
      h("div", { class: "grid grid-cols-1 @[32rem]:grid-cols-2" }, ...HISTORY_CATEGORIES.map(category)),
      h("div", { class: "flex justify-end" }, submit),
    );
    root.append(panel);
    refresh();
    return root;
  }
  return { view, reset, get dirty() { return changed(); }, get busy() { return busy; } };
}
