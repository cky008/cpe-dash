import { submitLock } from "./progress.ts";
import { MAX_PCI, type RatName } from "../../../src/rf-bounds.ts";
import { cellLockEffect, cellLockForm, driverFamilyOf, lockScopeText } from "../core/lock-form.ts";
import { bandLabel } from "../core/rf.ts";
import { locksGuarded, unconfirmedWrite } from "../core/device-access-view.ts";
import { lockRollbackNote } from "../core/self-heal-view.ts";
import type { AppContext } from "./context.ts";
import { byId, guardedBackdrop, h, icon, mount } from "./dom.ts";
import { helpMark } from "./help.ts";

export interface CellLockPrefill {
  rat: RatName;
  band: number;
  arfcn: number | null;
  pci: number | null;
}

/**
 * Cell / frequency lock form. Every field is checked the way the daemon checks it for the router in
 * use (`cellLockForm`), so the form shows the exact bound (LTE PCI 0–503, NR PCI 0–1007, the band's
 * 3GPP downlink ARFCN range) before sending. The verified router lists its own bands and may lock a
 * frequency alone; a router of another brand takes any 3GPP band and names a cell, and where its
 * brand locks several candidate cells at once the form takes more of them (`maxCells`).
 */
export function openCellLockDialog(ctx: AppContext, prefill: CellLockPrefill | null): void {
  const dialog = byId<HTMLDialogElement>("cellLockDialog");
  const lockForm = cellLockForm(ctx.store.state.scheduler);
  let rat: RatName = prefill?.rat ?? "NR";

  const ratSelect = h("select", { class: "select select-sm rounded-lg w-full" }, h("option", { attrs: { value: "LTE" } }, "LTE"), h("option", { attrs: { value: "NR" } }, "NR (5G)"));
  const bandSelect = h("select", { class: "select select-sm rounded-lg w-full num" });
  // Named outright: the hint under each field sits in its label and would be read into the name
  const arfcnInput = h("input", { class: "input input-sm rounded-lg w-full num", attrs: { type: "number", inputmode: "numeric", min: "0", step: "1", "aria-label": ctx.t("cl.arfcn") } });
  const pciInput = h("input", { class: "input input-sm rounded-lg w-full num", attrs: { type: "number", inputmode: "numeric", min: "0", step: "1", "aria-label": ctx.t("cl.pci") } });
  const freqOnly = h("input", { class: "checkbox checkbox-sm", attrs: { type: "checkbox" } });
  const arfcnHint = h("p", { class: "text-[0.6875rem] faint mt-1", attrs: { id: "clArfcnHint" } });
  const pciHint = h("p", { class: "text-[0.6875rem] faint mt-1", attrs: { id: "clPciHint" } });
  const bandHint = h("p", { class: "text-[0.6875rem] faint mt-1" });
  // Polite, not an alert: it changes as each key is typed, and an alert would cut in every time
  const formError = h("div", { class: "text-sm text-error min-h-5", attrs: { id: "clFormError", "aria-live": "polite" } });
  const submit = h("button", { class: "btn btn-warning btn-sm rounded-lg gap-1.5", attrs: { type: "submit" } }, icon("lock"), ctx.t("cl.confirm"));
  // Whether a lock that cuts the WAN is rolled back on its own, said before it is applied
  const rollback = lockRollbackNote(ctx.store.state.selfHeal, ctx.t, ctx.store.state.telemetry, locksGuarded(ctx.store.state.scheduler));

  // What this lock writes and what of it cannot be put back: a 5G one also clears the 4G part
  const scope = h("span", { class: "block mt-1 empty:hidden", data: { role: "lock-scope" } });
  const syncScope = (): void => scope.replaceChildren(...lockScopeText({ kind: "cell", rat }, ctx.store.state, ctx.t).map((line) => h("span", { class: "block mt-1" }, line)));

  // Further candidate cells, on a router that locks several of this RAT at once (the router picks among them)
  const moreRows: Array<{ band: HTMLSelectElement; arfcn: HTMLInputElement; pci: HTMLInputElement; row: HTMLElement }> = [];
  const moreList = h("div", { class: "space-y-2" });
  const moreHint = h("p", { class: "text-[0.6875rem] faint" });
  const moreAdd = h("button", { class: "btn btn-ghost btn-xs rounded-lg gap-1", attrs: { type: "button" } }, icon("plus"), ctx.t("cl.more_add"));
  const moreBox = h("div", { class: "space-y-2" }, h("span", { class: "fs-label" }, ctx.t("cl.more_title")), moreHint, moreList, moreAdd);
  const syncMore = (): void => {
    const max = lockForm.maxCells(rat);
    moreBox.hidden = max <= 1;
    moreHint.textContent = ctx.t("cl.more_hint", { max });
    moreAdd.disabled = moreRows.length >= max - 1;
  };
  const addMoreRow = (): void => {
    const band = h("select", { class: "select select-sm rounded-lg w-full num", attrs: { "aria-label": ctx.t("cl.band") } });
    mount(band, ...lockForm.bands(rat).map((b) => h("option", { attrs: { value: String(b) } }, bandLabel(rat, b))));
    band.value = bandSelect.value;
    const arfcn = h("input", { class: "input input-sm rounded-lg w-full num", attrs: { type: "number", inputmode: "numeric", min: "0", step: "1", "aria-label": ctx.t("cl.arfcn") } });
    const pci = h("input", { class: "input input-sm rounded-lg w-full num", attrs: { type: "number", inputmode: "numeric", min: "0", step: "1", "aria-label": ctx.t("cl.pci") } });
    const entry = { band, arfcn, pci, row: h("div") };
    const remove = h("button", { class: "btn btn-ghost btn-xs btn-square rounded-lg", attrs: { type: "button", "aria-label": ctx.t("cl.more_remove"), title: ctx.t("cl.more_remove") } }, icon("x"));
    remove.addEventListener("click", () => {
      moreRows.splice(moreRows.indexOf(entry), 1);
      entry.row.remove();
      syncMore();
      validate();
    });
    entry.row = h("div", { class: "grid grid-cols-[1fr_1fr_1fr_auto] gap-2 items-center" }, band, arfcn, pci, remove);
    for (const el of [band, arfcn, pci]) {
      el.addEventListener("input", () => validate());
      el.addEventListener("change", () => validate());
    }
    moreRows.push(entry);
    moreList.append(entry.row);
    syncMore();
    validate();
    arfcn.focus();
  };
  moreAdd.addEventListener("click", () => addMoreRow());
  /** The candidate cells as the daemon takes them, or what is wrong with the first that is not right. */
  const readMore = (first: { arfcn: number; pci: number | null }): { ok: true; cells: Array<{ band: number; arfcn: number; pci: number }> } | { ok: false; message: string } => {
    const seen = new Set<string>([`${first.arfcn}/${first.pci}`]);
    const cells: Array<{ band: number; arfcn: number; pci: number }> = [];
    for (const [i, entry] of moreRows.entries()) {
      const check = lockForm.check({ rat, band: Number(entry.band.value), arfcn: entry.arfcn.value.trim() === "" ? Number.NaN : Number(entry.arfcn.value), pci: entry.pci.value.trim() === "" ? Number.NaN : Number(entry.pci.value) });
      const n = i + 2;
      if (!check.ok) {
        const reason = check.field === "arfcn" ? ctx.t("cl.err_arfcn", { min: check.range?.[0] ?? 0, max: check.range?.[1] ?? 0 }) : check.field === "pci" ? ctx.t("cl.err_pci", { max: MAX_PCI[rat] }) : ctx.t("cl.err_band");
        return { ok: false, message: ctx.t("cl.err_more", { n, reason }) };
      }
      if (check.value.pci === null) return { ok: false, message: ctx.t("cl.err_more", { n, reason: ctx.t("cl.err_pci", { max: MAX_PCI[rat] }) }) };
      const key = `${check.value.arfcn}/${check.value.pci}`;
      if (seen.has(key)) return { ok: false, message: ctx.t("cl.err_more", { n, reason: ctx.t("cl.err_dup") }) };
      seen.add(key);
      cells.push({ band: check.value.band, arfcn: check.value.arfcn, pci: check.value.pci });
    }
    return { ok: true, cells };
  };

  const fillBands = (selected: number | null): void => {
    const bands = lockForm.bands(rat);
    mount(bandSelect, ...bands.map((b) => h("option", { attrs: { value: String(b) } }, bandLabel(rat, b))));
    bandSelect.value = String(selected !== null && bands.includes(selected) ? selected : (bands[0] ?? ""));
    // The verified router's own bands are few enough to name; another brand gets the whole 3GPP table
    bandHint.textContent = lockForm.driver ? ctx.t("cl.band_hint_any") : ctx.t("cl.band_hint", { bands: bands.map((b) => bandLabel(rat, b)).join(" ") });
  };

  const validate = (): ReturnType<typeof lockForm.check> => {
    const band = Number(bandSelect.value);
    const range = lockForm.range(rat, band);
    arfcnHint.textContent = range ? ctx.t("cl.arfcn_hint", { band: bandLabel(rat, band), min: range[0], max: range[1] }) : "";
    pciHint.textContent = ctx.t("cl.pci_hint", { rat, max: MAX_PCI[rat] });
    pciInput.max = String(MAX_PCI[rat]);
    pciInput.disabled = freqOnly.checked;
    const check = lockForm.check({
      rat,
      band,
      arfcn: arfcnInput.value.trim() === "" ? Number.NaN : Number(arfcnInput.value),
      pci: freqOnly.checked ? null : pciInput.value.trim() === "" ? Number.NaN : Number(pciInput.value),
    });
    for (const [el, field, hint] of [
      [arfcnInput, "arfcn", arfcnHint],
      [pciInput, "pci", pciHint],
    ] as const) {
      const bad = !check.ok && check.field === field && el.value.trim() !== "";
      el.classList.toggle("input-error", bad);
      // Tied to the field, so the error is read when it has focus, not only shown in red
      // The allowed range is its description, kept apart from its name
      if (bad) {
        el.setAttribute("aria-invalid", "true");
        el.setAttribute("aria-describedby", `clFormError ${hint.id}`);
      } else {
        el.removeAttribute("aria-invalid");
        el.setAttribute("aria-describedby", hint.id);
      }
    }
    const more = check.ok && moreRows.length > 0 ? readMore(check.value) : null;
    if (check.ok && more && !more.ok) {
      formError.textContent = more.message;
      submit.disabled = true;
      return check;
    }
    if (check.ok) formError.textContent = "";
    else if (check.field === "band") formError.textContent = ctx.t("cl.err_band");
    else if (check.field === "arfcn" && arfcnInput.value.trim() !== "") formError.textContent = ctx.t("cl.err_arfcn", { min: check.range?.[0] ?? 0, max: check.range?.[1] ?? 0 });
    else if (check.field === "pci" && pciInput.value.trim() !== "") formError.textContent = ctx.t("cl.err_pci", { max: MAX_PCI[rat] });
    else formError.textContent = "";
    submit.disabled = !check.ok;
    return check;
  };

  ratSelect.addEventListener("change", () => {
    rat = ratSelect.value === "LTE" ? "LTE" : "NR";
    fillBands(null);
    // Candidate cells are of one network: another one starts the list again
    for (const entry of moreRows.splice(0)) entry.row.remove();
    syncMore();
    syncScope();
    validate();
  });
  for (const el of [bandSelect, arfcnInput, pciInput, freqOnly]) {
    el.addEventListener("input", () => validate());
    el.addEventListener("change", () => validate());
  }

  const form = h(
    "form",
    { class: "modal-box sm:max-w-md space-y-3" },
    h("h3", { class: "text-lg font-bold serif flex items-center gap-2" }, icon("lock", "text-warning"), ctx.t("cl.title"), helpMark(ctx, "lock-cell")),
    h(
      "div",
      { class: "grid grid-cols-2 gap-3" },
      h("label", { class: "block" }, h("span", { class: "fs-label" }, ctx.t("cl.rat")), ratSelect),
      h("label", { class: "block" }, h("span", { class: "fs-label" }, ctx.t("cl.band")), bandSelect)
    ),
    bandHint,
    h("label", { class: "block" }, h("span", { class: "fs-label" }, ctx.t("cl.arfcn")), arfcnInput, arfcnHint),
    h("label", { class: "block" }, h("span", { class: "fs-label" }, ctx.t("cl.pci")), pciInput, pciHint),
    lockForm.pciRequired ? null : h("label", { class: "flex items-center gap-2 text-sm cursor-pointer" }, freqOnly, ctx.t("cl.freq_only")),
    moreBox,
    h(
      "div",
      { class: "fs-notice", data: { tone: "pending" } },
      icon("alert", "text-warning mt-0.5"),
      h(
        "span",
        null,
        ctx.t("cl.warning"),
        scope,
        rollback ? h("span", { class: "block mt-1" }, rollback) : null,
        // The same note the controls drawer adds to a write nobody checked on this model
        unconfirmedWrite(ctx.store.state.scheduler, ["cellLock"]) ? h("span", { class: "block mt-1", data: { role: "experimental" } }, ctx.t("ctl.experimental_note")) : null,
        // A router whose cell lock takes effect only once it restarts
        cellLockEffect(driverFamilyOf(ctx.store.state.scheduler)) === "restart" ? h("span", { class: "block mt-1" }, ctx.t("cl.effect_restart")) : null
      )
    ),
    formError,
    h(
      "div",
      { class: "modal-action mt-0" },
      h("button", { class: "btn btn-ghost btn-sm rounded-lg", attrs: { type: "button" }, on: { click: () => dialog.close() } }, ctx.t("common.cancel")),
      submit
    )
  );

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const check = validate();
    if (!check.ok) return;
    const more = moreRows.length > 0 ? readMore(check.value) : null;
    if (more && !more.ok) return;
    submit.disabled = true;
    // Locking can take the router a few seconds: say so on the button until it answers
    submit.replaceChildren(h("span", { class: "loading loading-spinner loading-xs", attrs: { "aria-hidden": "true" } }), ctx.t("cl.applying"));
    void submitLock(ctx, ctx.api.cellLock({ rat: check.value.rat, band: check.value.band, arfcn: check.value.arfcn, pci: check.value.pci, ...(more?.ok && more.cells.length > 0 ? { more: more.cells } : {}) }))
      .then(() => dialog.close())
      .catch((err: unknown) => {
        formError.textContent = ctx.describeError(err);
        submit.replaceChildren(icon("lock"), ctx.t("cl.confirm"));
        submit.disabled = false;
      });
  });

  ratSelect.value = rat;
  fillBands(prefill?.band ?? null);
  arfcnInput.value = prefill?.arfcn === null || prefill?.arfcn === undefined ? "" : String(prefill.arfcn);
  pciInput.value = prefill?.pci === null || prefill?.pci === undefined ? "" : String(prefill.pci);
  freqOnly.checked = prefill !== null && prefill.pci === null;
  // A click beside the form keeps what was typed: only Cancel or Esc close it
  mount(dialog, form, guardedBackdrop(ctx.t("common.close"), () => undefined));
  syncMore();
  syncScope();
  validate();
  dialog.showModal();
  // The first field, not the "?" in the title, which showModal would pick; with a cell filled in, its channel
  const first = prefill ? arfcnInput : ratSelect;
  first.focus();
}
