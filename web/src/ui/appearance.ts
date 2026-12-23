import { customThemeIssues, normalizeHex } from "../core/colors.ts";
import { type Locale, type MessageParams, interpolate } from "../core/i18n.ts";
import {
  ACCENTS,
  type AccentId,
  CUSTOM_THEME,
  type CustomTheme,
  DEFAULT_CUSTOM_THEMES,
  type Preferences,
  THEME_META,
  type ThemeId,
  type ThemeScheme,
  isAccentId,
  isThemeId,
  savePreference,
  themeScheme,
} from "../core/prefs.ts";
import { type ThemeChoice, type ThemeSlot, currentSlot, pickTheme, selectedTheme, setFollowSystem, shownTheme, switchCustomScheme, themeGroups } from "../core/theme-choice.ts";
import { type SeasonView, bonusOf, editionOf, festiveMotionOn, themeLimited, themeOffered } from "../core/seasonal.ts";
import type { AppearanceTextKey } from "../i18n/appearance.ts";
import { ACCENT_NAMES, THEME_NAMES, FAMILY_NAMES, FESTIVE_MOTION_HINTS, FESTIVE_MOTION_NAMES, dayName } from "../i18n/theme-names.ts";
import type { AppContext } from "./context.ts";
import { byId, h, icon, modalBackdrop, mount } from "./dom.ts";
import { applyTheme, systemIsDark } from "./theme.ts";

/** Swatch colours (the light-scheme value of each accent; `default` shows a sampler of theme primaries). */
const ACCENT_SWATCH: Readonly<Record<Exclude<AccentId, "custom">, string>> = {
  default: "conic-gradient(from 45deg, oklch(55.5% 0.19 257) 0 90deg, oklch(58% 0.15 5) 90deg 180deg, oklch(53% 0.08 192) 180deg 270deg, oklch(56% 0.18 33) 270deg)",
  sky: "oklch(55.5% 0.19 257)",
  cinnabar: "oklch(55% 0.19 30)",
  sakura: "oklch(56% 0.16 358)",
  amber: "oklch(56% 0.14 55)",
  jade: "oklch(54% 0.11 168)",
  asagi: "oklch(52% 0.1 212)",
  indigo: "oklch(48% 0.16 268)",
  violet: "oklch(54% 0.18 300)",
  graphite: "oklch(40% 0.012 260)",
};

const CUSTOM_FIELDS = ["background", "text", "primary"] as const satisfies ReadonlyArray<keyof CustomTheme>;
type CustomField = (typeof CUSTOM_FIELDS)[number];

/** The appearance dialog (a lazy chunk); `theme.ts` keeps the page in sync with the preferences. */
export function mountAppearance(ctx: AppContext, switchLocale: (locale: Locale) => Promise<void>): { open(): void; refresh(): void } {
  const dialog = byId<HTMLDialogElement>("appearanceDialog");
  const t = (key: AppearanceTextKey, params?: MessageParams): string => interpolate(ctx.words.appearance[key], params);
  let slot: ThemeSlot = currentSlot(systemIsDark());
  let privacyError = false;

  const save = (changes: Partial<Preferences>): void => {
    Object.assign(ctx.prefs, changes);
    for (const key of Object.keys(changes) as Array<keyof Preferences>) savePreference(ctx.storage, key, ctx.prefs[key]);
  };
  const choice = (): ThemeChoice => ctx.prefs;
  /** Term help: every "?" mark follows `<html data-help>` at once, no re-render. */
  const helpToggle = (): HTMLInputElement => {
    const input = h("input", { class: "toggle toggle-sm toggle-primary", attrs: { type: "checkbox", role: "switch", "data-help-toggle": "" } });
    input.checked = ctx.prefs.showHelp;
    input.addEventListener("change", () => {
      save({ showHelp: input.checked });
      document.documentElement.dataset["help"] = input.checked ? "on" : "off";
    });
    return input;
  };
  /** The one-key shortcuts: voice input, or a screen reader passing keys through, can set them off by accident. */
  const shortcutsToggle = (): HTMLInputElement => {
    const input = h("input", { class: "toggle toggle-sm toggle-primary", attrs: { type: "checkbox", role: "switch", "data-shortcuts-toggle": "" } });
    input.checked = ctx.prefs.singleKeyShortcuts;
    input.addEventListener("change", () => {
      save({ singleKeyShortcuts: input.checked });
      document.documentElement.dataset["shortcuts"] = input.checked ? "on" : "off";
    });
    return input;
  };
  document.documentElement.dataset["shortcuts"] = ctx.prefs.singleKeyShortcuts ? "on" : "off";
  /** The cards greyed out while their readings are not being updated: `<html data-dim-stale>`, off unless turned on. */
  const dimToggle = (): HTMLInputElement => {
    const input = h("input", { class: "toggle toggle-sm toggle-primary", attrs: { type: "checkbox", role: "switch", "data-dim-toggle": "" } });
    input.checked = ctx.prefs.dimStale;
    input.addEventListener("change", () => {
      save({ dimStale: input.checked });
      document.documentElement.dataset["dimStale"] = input.checked ? "on" : "off";
    });
    return input;
  };
  /** The moving part of the seasonal or bonus theme that is on; nothing under any other theme. */
  const motionSwitch = (): HTMLElement | null => {
    const theme = document.documentElement.dataset["theme"];
    const words = editionOf(theme)?.festival ?? bonusOf(theme)?.id;
    if (!words) return null;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const input = h("input", { class: "toggle toggle-sm toggle-primary", attrs: { type: "checkbox", role: "switch", "data-festive-motion-toggle": "", "aria-describedby": "festiveMotionHint" } });
    input.checked = festiveMotionOn(ctx.prefs.festiveMotion, reduced);
    input.disabled = reduced;
    input.addEventListener("change", () => {
      save({ festiveMotion: input.checked });
      // The edition's module watches this
      document.documentElement.dataset["festiveMotion"] = input.checked ? "on" : "off";
    });
    return h(
      "div",
      null,
      h("label", { class: "flex items-center justify-between gap-3 cursor-pointer" }, h("span", { class: "text-sm" }, FESTIVE_MOTION_NAMES[ctx.tr.locale][words]), input),
      h("p", { class: "text-xs muted mt-1", attrs: { id: "festiveMotionHint" } }, reduced ? t("reduced_motion") : FESTIVE_MOTION_HINTS[ctx.tr.locale][words])
    );
  };
  const show = (animate: boolean): void => applyTheme(ctx.prefs, animate, ctx.season.view());
  const themeName = (id: ThemeId): string => THEME_NAMES[ctx.tr.locale][id];

  const themeCard = (id: ThemeId, view: SeasonView): HTMLElement => {
    const prefs = ctx.prefs;
    const badges = prefs.followSystem
      ? [shownTheme(prefs, "day", view) === id ? "sun" : null, shownTheme(prefs, "night", view) === id ? "moon" : null].filter((b): b is string => b !== null)
      : [];
    const shown = shownTheme(prefs, slot, view);
    const own = id !== shown && id === selectedTheme(choice(), slot);
    return h(
      "button",
      {
        class: `theme-card ${id === shown ? "is-selected" : ""}`,
        attrs: { type: "button", "aria-pressed": String(id === shown) },
        data: { themeOption: id },
      },
      h(
        "div",
        { class: "preview", attrs: { "data-theme": id, "data-scheme": themeScheme(id, prefs.customTheme) } },
        h(
          "div",
          { class: "w-[34%] bg-base-200 p-1.5 space-y-1" },
          h("div", { class: "h-1 w-3/4 rounded-full bg-primary" }),
          h("div", { class: "h-1 rounded-full bg-base-content/20" }),
          h("div", { class: "h-1 w-2/3 rounded-full bg-base-content/20" })
        ),
        h(
          "div",
          { class: "flex-1 bg-base-100 p-1.5 flex flex-col gap-1" },
          h("div", { class: "h-1.5 w-2/3 rounded-full bg-base-content/70" }),
          h("div", { class: "h-1 w-5/6 rounded-full bg-base-content/15" }),
          h("div", { class: "mt-auto self-end h-2.5 w-7 rounded-full bg-primary" })
        ),
        badges.length > 0 ? h("span", { class: "slot-badges" }, ...badges.map((b) => h("span", { class: "slot-badge" }, icon(b)))) : null,
        themeLimited(id, view) ? h("span", { class: "absolute top-1 left-1 rounded-full px-1.5 text-[0.625rem] leading-4 bg-secondary text-secondary-content" }, t("limited")) : null
      ),
      h("span", { class: "theme-name" }, themeName(id)),
      own ? h("span", { class: "text-[0.6875rem] leading-tight font-medium text-primary", data: { ownTheme: "" } }, t("own_theme")) : h("span", { class: "theme-family" }, FAMILY_NAMES[ctx.tr.locale][THEME_META[id].family])
    );
  };

  const group = (label: string, ids: ReadonlyArray<ThemeId>, view: SeasonView): HTMLElement =>
    h("div", null, h("div", { class: "text-[0.6875rem] faint mb-2" }, label), h("div", { class: "grid grid-cols-3 sm:grid-cols-4 gap-x-3 gap-y-3.5" }, ...ids.map((id) => themeCard(id, view))));

  /** What would make the custom theme hard to read; a mode that does not match the background comes with a one-tap switch. */
  const contrastNotes = (custom: CustomTheme): HTMLElement[] =>
    customThemeIssues(custom).map((issue) => {
      if (issue.kind === "scheme") {
        const dark = issue.suggest === "dark";
        return h(
          "p",
          { class: "flex flex-wrap items-center gap-x-2 gap-y-1" },
          h("span", null, t(dark ? "scheme_mismatch_dark" : "scheme_mismatch_light")),
          h("button", { class: "btn btn-xs btn-outline", attrs: { type: "button" }, data: { customScheme: issue.suggest } }, icon(dark ? "moon" : "sun"), t(dark ? "scheme_use_dark" : "scheme_use_light"))
        );
      }
      return h("p", null, t(issue.kind === "text" ? "contrast_low" : "primary_low", { ratio: issue.ratio.toFixed(1) }));
    });

  const customEditor = (): HTMLElement => {
    const custom = ctx.prefs.customTheme;
    const label: Record<CustomField, AppearanceTextKey> = { background: "custom_background", text: "custom_text", primary: "custom_primary" };
    const schemes: ReadonlyArray<ThemeScheme> = ["light", "dark"];
    return h(
      "div",
      { class: "custom-editor mt-4 rounded-xl p-3.5 space-y-3" },
      h(
        "div",
        { class: "flex items-center justify-between gap-3" },
        h("span", { class: "text-sm font-medium" }, t("custom_title")),
        h(
          "div",
          { class: "join", attrs: { role: "group", "aria-label": t("custom_scheme") } },
          ...schemes.map((scheme) =>
            h(
              "button",
              { class: `btn btn-xs join-item ${custom.scheme === scheme ? "btn-primary" : "btn-ghost"}`, attrs: { type: "button", "aria-pressed": String(custom.scheme === scheme) }, data: { customScheme: scheme } },
              icon(scheme === "light" ? "sun" : "moon"),
              t(scheme === "light" ? "scheme_light" : "scheme_dark")
            )
          )
        )
      ),
      h(
        "div",
        { class: "grid grid-cols-3 gap-2" },
        ...CUSTOM_FIELDS.map((field) =>
          h(
            "label",
            { class: "color-field" },
            h("input", { attrs: { type: "color", value: custom[field], "aria-label": t(label[field]) }, data: { customField: field } }),
            h("span", { class: "min-w-0" }, h("span", { class: "block text-xs" }, t(label[field])), h("span", { class: "block text-[0.6875rem] faint num", data: { hexOf: field } }, custom[field]))
          )
        )
      ),
      h("div", { class: "fs-notice flex-col text-xs empty:hidden", data: { tone: "danger", contrastNote: "1" }, attrs: { role: "status" } }, ...contrastNotes(custom)),
      h(
        "div",
        { class: "flex items-center justify-between gap-3" },
        h("span", { class: "text-[0.6875rem] faint" }, t("custom_hint")),
        h("button", { class: "btn btn-ghost btn-xs shrink-0", attrs: { type: "button" }, data: { customReset: "1" } }, t("custom_reset"))
      )
    );
  };

  const accentSwatches = (): HTMLElement[] => {
    const current = ctx.prefs.accent;
    const presets = ACCENTS.filter((id): id is Exclude<AccentId, "custom"> => id !== "custom").map((id) =>
      h(
        "button",
        {
          class: `swatch ${id === current ? "is-selected" : ""}`,
          title: ACCENT_NAMES[ctx.tr.locale][id],
          attrs: { type: "button", "aria-label": ACCENT_NAMES[ctx.tr.locale][id], "aria-pressed": String(id === current) },
          data: { accentOption: id },
          style: `background:${ACCENT_SWATCH[id]}`,
        },
        id === current ? icon("check", "text-white text-sm") : null
      )
    );
    const picker = h(
      "label",
      { class: `swatch swatch-custom ${current === "custom" ? "is-selected" : ""}`, title: t("accent_pick"), data: { accentOption: "custom" } },
      h("input", { attrs: { type: "color", value: ctx.prefs.accentColor, "aria-label": t("accent_pick") }, data: { accentColor: "1" } })
    );
    return [...presets, picker];
  };

  const render = (): void => {
    const prefs = ctx.prefs;
    const view = ctx.season.view();
    const groups = themeGroups((id) => themeOffered(id, view));
    const editing = shownTheme(prefs, slot, view);
    /** The seasonal pair lies over the person's own theme (in the slot being edited). */
    const lent = editing !== selectedTheme(choice(), slot);
    const limited = [...groups.light, ...groups.dark].some((id) => themeLimited(id, view));
    const modes: Array<[boolean, AppearanceTextKey]> = [
      [true, "mode_system"],
      [false, "mode_fixed"],
    ];
    const slots: Array<[ThemeSlot, string, AppearanceTextKey, ThemeId]> = [
      ["day", "sun", "slot_day", shownTheme(prefs, "day", view)],
      ["night", "moon", "slot_night", shownTheme(prefs, "night", view)],
    ];
    const languages: Array<[Locale, string]> = [
      ["zh-CN", "简体中文"],
      ["en", "English"],
    ];
    mount(
      dialog,
      h(
        "div",
        // A flex column, so a phone can bring Language up: the header has no language switch there (B27)
        { class: "modal-box sm:max-w-lg p-6 flex flex-col gap-6" },
        h(
          "div",
          { class: "flex items-start justify-between order-first" },
          h(
            "div",
            null,
            h("h3", { class: "text-lg font-bold serif" }, t("title")),
            h("p", { class: "text-xs muted mt-0.5" }, t("subtitle", { themes: groups.light.length + groups.dark.length, accents: ACCENTS.length - 2 }))
          ),
          h("form", { attrs: { method: "dialog" } }, h("button", { class: "btn btn-ghost btn-sm btn-circle", attrs: { "aria-label": t("close") } }, icon("x", "text-base")))
        ),
        h(
          "section",
          { class: "space-y-4" },
          h(
            "div",
            { class: "flex flex-wrap items-center justify-between gap-2" },
            h("h4", { class: "fs-label" }, t("theme")),
            h(
              "div",
              { class: "join", attrs: { role: "group", "aria-label": t("theme") } },
              ...modes.map(([follow, key]) =>
                h("button", { class: `btn btn-xs join-item ${prefs.followSystem === follow ? "btn-primary" : "btn-ghost"}`, attrs: { type: "button", "aria-pressed": String(prefs.followSystem === follow) }, data: { followOption: follow ? "1" : "0" } }, t(key))
              )
            )
          ),
          prefs.followSystem
            ? h(
                "div",
                { class: "grid grid-cols-2 gap-2", attrs: { role: "group", "aria-label": t("slot_group") } },
                ...slots.map(([id, glyph, key, theme]) =>
                  h(
                    "button",
                    { class: `slot-tab ${slot === id ? "is-active" : ""}`, attrs: { type: "button", "aria-pressed": String(slot === id) }, data: { slotOption: id } },
                    icon(glyph, "text-base"),
                    h("span", { class: "min-w-0 text-left" }, h("span", { class: "block text-[0.6875rem] faint" }, t(key)), h("span", { class: "block text-sm font-medium truncate" }, themeName(theme)))
                  )
                )
              )
            : null,
          h("p", { class: "text-xs muted" }, prefs.followSystem ? t("hint_system", { slot: t(slot === "day" ? "slot_day" : "slot_night") }) : t("hint_fixed")),
          group(t("group_light"), groups.light, view),
          group(t("group_dark"), groups.dark, view),
          limited || lent
            ? h(
                "div",
                { class: "space-y-2", data: { seasonNote: "" } },
                limited && view.season ? h("p", { class: "text-xs muted" }, t("limited_note", { date: dayName(ctx.tr.locale, view.season.lastDay) })) : null,
                lent ? h("button", { class: "btn btn-sm btn-outline", attrs: { type: "button" }, data: { ownLook: "" } }, t("own_look")) : null
              )
            : null,
          motionSwitch(),
          h("div", null, group(t("group_custom"), groups.custom, view), editing === CUSTOM_THEME ? customEditor() : null)
        ),
        h(
          "section",
          null,
          h(
            "div",
            { class: "flex items-baseline justify-between mb-3" },
            h("h4", { class: "fs-label" }, t("accent")),
            h("span", { class: "text-xs font-medium text-primary", data: { accentName: "1" } }, ACCENT_NAMES[ctx.tr.locale][prefs.accent])
          ),
          h("div", { class: "flex flex-wrap gap-3", attrs: { role: "group", "aria-label": t("accent") } }, ...accentSwatches()),
          h("p", { class: "text-[0.6875rem] faint mt-2.5" }, t(lent ? "accent_season" : "accent_hint"))
        ),
        h(
          "section",
          { class: "max-sm:order-first" },
          h("h4", { class: "fs-label mb-3" }, t("language")),
          h(
            "div",
            { class: "join w-full" },
            ...languages.map(([code, name]) =>
              h("button", { class: `btn btn-sm join-item flex-1 ${ctx.tr.locale === code ? "btn-primary" : "btn-ghost"}`, attrs: { type: "button", "aria-pressed": String(ctx.tr.locale === code) }, data: { localeOption: code } }, name)
            )
          )
        ),
        h(
          "section",
          null,
          h("h4", { class: "fs-label mb-3" }, t("privacy")),
          h("div", { class: "join w-full", attrs: { role: "group", "aria-label": t("privacy") } },
            ...([true, false] as const).map(mask =>
              h("button", { class: `btn btn-sm join-item flex-1 ${!privacyError && prefs.maskOnOpen === mask ? "btn-primary" : "btn-ghost"}`,
                attrs: { type: "button", "aria-pressed": String(!privacyError && prefs.maskOnOpen === mask) }, data: { maskOnOpen: mask ? "1" : "0" } },
              t(mask ? "mask" : "reveal"))
            )
          ),
          h("p", { class: "text-xs muted mt-2" }, t("privacy_hint")),
          h("p", { class: "text-xs text-error mt-2 empty:hidden", attrs: { role: "alert", "data-privacy-error": "" } },
            privacyError ? t("privacy_error") : "")
        ),
        h(
          "section",
          null,
          h("h4", { class: "fs-label mb-3" }, t("help")),
          h("label", { class: "flex items-center justify-between gap-3 cursor-pointer" }, h("span", { class: "text-sm" }, t("help_toggle")), helpToggle()),
          h("p", { class: "text-xs muted mt-2" }, t("help_hint"))
        ),
        h(
          "section",
          null,
          h("h4", { class: "fs-label mb-3" }, t("shortcuts")),
          h("label", { class: "flex items-center justify-between gap-3 cursor-pointer" }, h("span", { class: "text-sm" }, t("shortcuts_toggle")), shortcutsToggle()),
          h("p", { class: "text-xs muted mt-2" }, t("shortcuts_hint"))
        ),
        h(
          "section",
          null,
          h("h4", { class: "fs-label mb-3" }, t("stale")),
          h("label", { class: "flex items-center justify-between gap-3 cursor-pointer" }, h("span", { class: "text-sm" }, t("stale_toggle")), dimToggle()),
          h("p", { class: "text-xs muted mt-2" }, t("stale_hint"))
        )
      ),
      modalBackdrop(ctx.t("common.close"))
    );
  };

  /** Mark the chosen accent in place: re-rendering would close an open colour picker. */
  const markAccent = (): void => {
    for (const el of dialog.querySelectorAll<HTMLElement>("[data-accent-option]")) {
      const selected = el.dataset["accentOption"] === ctx.prefs.accent;
      el.classList.toggle("is-selected", selected);
      if (el instanceof HTMLButtonElement) el.setAttribute("aria-pressed", String(selected));
      if (el instanceof HTMLButtonElement) el.replaceChildren(...(selected ? [icon("check", "text-white text-sm")] : []));
    }
    const name = dialog.querySelector<HTMLElement>("[data-accent-name]");
    if (name) name.textContent = ACCENT_NAMES[ctx.tr.locale][ctx.prefs.accent];
  };

  const setCustomTheme = (custom: CustomTheme, animate: boolean): void => {
    save({ customTheme: custom });
    show(animate);
  };

  dialog.addEventListener("click", (event) => {
    const el = event.target instanceof Element ? event.target : null;
    const theme = el?.closest<HTMLElement>("[data-theme-option]")?.dataset["themeOption"];
    const accent = el?.closest<HTMLElement>("[data-accent-option]")?.dataset["accentOption"];
    const follow = el?.closest<HTMLElement>("[data-follow-option]")?.dataset["followOption"];
    const slotOption = el?.closest<HTMLElement>("[data-slot-option]")?.dataset["slotOption"];
    const scheme = el?.closest<HTMLElement>("[data-custom-scheme]")?.dataset["customScheme"];
    const locale = el?.closest<HTMLElement>("[data-locale-option]")?.dataset["localeOption"];
    const mask = el?.closest<HTMLElement>("[data-mask-on-open]")?.dataset["maskOnOpen"];
    if (mask === "1" || mask === "0") {
      const masked = mask === "1";
      privacyError = !savePreference(ctx.storage, "maskOnOpen", masked);
      ctx.prefs.maskOnOpen = privacyError || masked;
      ctx.privacy.setGlobal(masked);
      const error = dialog.querySelector("[data-privacy-error]");
      if (error) error.textContent = privacyError ? t("privacy_error") : "";
      for (const button of dialog.querySelectorAll<HTMLButtonElement>("[data-mask-on-open]")) {
        const selected = !privacyError && button.dataset["maskOnOpen"] === mask;
        button.setAttribute("aria-pressed", String(selected));
        button.classList.toggle("btn-primary", selected);
        button.classList.toggle("btn-ghost", !selected);
      }
    } else if (isThemeId(theme)) {
      const picked = pickTheme(ctx.prefs, slot, theme, ctx.season.view());
      save(picked.changes);
      if (picked.season !== undefined) ctx.season.choose(picked.season);
      else show(true);
      render();
    } else if (el?.closest("[data-own-look]")) {
      ctx.season.choose("off");
      render();
    } else if (isAccentId(accent)) {
      save({ accent });
      show(true);
      // The custom swatch is a <label>: its colour picker opens on this click, so update in place
      if (accent === "custom") markAccent();
      else render();
    } else if (follow === "1" || follow === "0") {
      save(setFollowSystem(choice(), follow === "1", systemIsDark()));
      slot = currentSlot(systemIsDark());
      show(true);
      render();
    } else if (slotOption === "day" || slotOption === "night") {
      slot = slotOption;
      render();
    } else if (scheme === "light" || scheme === "dark") {
      setCustomTheme(switchCustomScheme(ctx.prefs.customTheme, scheme), true);
      render();
    } else if (el?.closest("[data-custom-reset]")) {
      setCustomTheme({ ...DEFAULT_CUSTOM_THEMES[ctx.prefs.customTheme.scheme] }, true);
      render();
    } else if (locale === "zh-CN" || locale === "en") {
      // The other language's dictionary loads on first use: offline, or after an upgrade took its old chunk away, say so
      switchLocale(locale).catch(() => ctx.toast(ctx.t("err.network"), "error"));
    }
  });

  // Colour pickers fire `input` while dragging: update the page live without rebuilding the dialog
  dialog.addEventListener("input", (event) => {
    const el = event.target instanceof HTMLInputElement ? event.target : null;
    const value = normalizeHex(el?.value);
    if (!el || !value) return;
    const field = el.dataset["customField"];
    if (field === "background" || field === "text" || field === "primary") {
      setCustomTheme({ ...ctx.prefs.customTheme, [field]: value }, false);
      const hex = dialog.querySelector<HTMLElement>(`[data-hex-of="${field}"]`);
      if (hex) hex.textContent = value;
      const note = dialog.querySelector<HTMLElement>("[data-contrast-note]");
      if (note) note.replaceChildren(...contrastNotes(ctx.prefs.customTheme));
    } else if (el.dataset["accentColor"]) {
      save({ accent: "custom", accentColor: value });
      show(false);
      markAccent();
    }
  });

  ctx.tr.onChange(() => {
    if (dialog.open) render();
  });

  return {
    refresh: render,
    open: () => {
      slot = currentSlot(systemIsDark());
      render();
      dialog.showModal();
    },
  };
}
