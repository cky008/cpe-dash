import type { StatusLine } from "../core/status-view.ts";
import { type Child, h, holdBusy, icon, isBusy } from "./dom.ts";

/** Shared building blocks: card heads, key/value rows, busy buttons and empty states. */

/**
 * Card title with right-aligned controls. On a narrow screen the controls wrap below the title as a
 * group instead of squeezing it, and no control breaks its own label across lines.
 */
export function cardHead(title: Child, ...trailing: Child[]): HTMLElement {
  return h(
    "div",
    { class: "fs-card-head" },
    h("h2", { class: "fs-card-title" }, title),
    h("div", { class: "ml-auto flex flex-wrap items-center justify-end gap-1.5 *:shrink-0 *:whitespace-nowrap" }, ...trailing)
  );
}

const TONE_CLASS: Readonly<Record<StatusLine["tone"], string>> = { ok: "text-success", warn: "text-warning", bad: "text-error", plain: "" };

/** A status value in the colour of its tone. */
export function toneSpan(line: StatusLine): HTMLElement {
  return h("span", { class: TONE_CLASS[line.tone] }, line.text);
}

/** A label and its value; a long value (an IPv6 address, an ICCID) wraps rather than being cut off. */
export function kv(label: Child, value: Child, valueClass = "num text-right"): HTMLElement {
  return h("div", { class: "fs-kv" }, h("span", { class: "muted shrink-0" }, label), h("span", { class: `${valueClass} min-w-0 [overflow-wrap:anywhere]` }, value));
}

/** Spinner-guarded async button action. */
export function runBusy(button: HTMLButtonElement, task: () => Promise<void>): void {
  if (button.disabled || isBusy(button)) return;
  // Held by place, so a redraw while the task runs keeps the new button busy too (see `mount`)
  const done = holdBusy(button);
  // Not awaited: the button frees itself when the task ends; the task reports its own errors
  void task().finally(done);
}

/** A section this model does not provide (multi-model phase 2), with the router's code when it gave one. */
export function unavailableState(t: (key: "dev.unavailable" | "dev.unavailable_code", params?: Record<string, string>) => string, iconName: string, code: string | null): HTMLElement {
  return emptyState(iconName, code ? t("dev.unavailable_code", { code }) : t("dev.unavailable"));
}

export function emptyState(iconName: string, title: string, hint?: string): HTMLElement {
  return h(
    "div",
    { class: "flex flex-col items-center justify-center text-center gap-2 py-10 px-6 anim-fade fs-empty", data: { empty: iconName } },
    icon(iconName, "text-3xl faint"),
    h("div", { class: "text-sm muted" }, title),
    hint ? h("div", { class: "text-xs faint max-w-sm" }, hint) : null
  );
}

/** A list whose data has not arrived yet: it says it is loading, never that there is nothing. */
export function loadingState(label: string): HTMLElement {
  return h(
    "div",
    { class: "flex flex-col items-center justify-center text-center gap-2 py-10 px-6 anim-fade", attrs: { role: "status", "aria-busy": "true" }, data: { loading: "1" } },
    h("span", { class: "loading loading-dots loading-md text-base-content/40", attrs: { "aria-hidden": "true" } }),
    h("div", { class: "text-sm muted" }, label)
  );
}
