import type { EggFound } from "../core/eggs.ts";
import type { Locale } from "../core/i18n.ts";
import { type ThemeId, effectiveTheme } from "../core/prefs.ts";
import { type BonusEditionId, type Edition, type EditionId, bonusOf, editionOf, findEgg, noticeSeason, unlockEdition } from "../core/seasonal.ts";
import { FESTIVAL_NAMES, THEME_NAMES, dayName } from "../i18n/theme-names.ts";
import type { AppContext } from "./context.ts";
import { byId } from "./dom.ts";
import { systemIsDark } from "./theme.ts";

/** What every edition shares while one of its themes is on (a lazy chunk): the notice, what finding an egg says, and dressing the bonus pair. */

const root = document.documentElement;

/** Each edition's own easter eggs, a chunk each. */
const EGGS: Readonly<Record<EditionId, () => Promise<{ hatchEggs(ctx: AppContext, found: EggFound): void }>>> = {
  "christmas-2026": () => import("./eggs-christmas-2026.ts"),
};

/** What each bonus pair wears, a chunk each: puts it on and returns how to take it off. */
const BONUS: Readonly<Record<BonusEditionId, () => Promise<() => () => void>>> = {
  "christmas-2026": () => import("./decor-christmas-2026-gingerbread.ts").then((m) => m.wearGingerbread),
};

const themeNames = (locale: Locale, { dark, light }: { dark: ThemeId; light: ThemeId }): string =>
  new Intl.ListFormat(locale).format([dark, light].map((id) => (locale === "en" ? THEME_NAMES[locale][id] : `「${THEME_NAMES[locale][id]}」`)));

/** Once a season, when the themes have come on by themselves: what they are, until when, and the way back. */
function announce(ctx: AppContext): void {
  const { season } = ctx.season.view();
  const own = effectiveTheme(ctx.prefs, systemIsDark());
  if (!season || own === root.dataset["theme"] || !noticeSeason(ctx.storage, season)) return;
  const { locale } = ctx.tr;
  const name = FESTIVAL_NAMES[locale][season.edition.festival] ?? "";
  const date = dayName(locale, season.lastDay);
  ctx.toast(
    ctx.tr.pick(`${name}限时主题已启用，到 ${date}。不喜欢可以到「烽燧设置 → 外观」换回原来的。`, `The ${name} theme is on until ${date}. You can switch back in FengSui settings → Appearance.`),
    "info",
    { label: ctx.tr.pick("换回", "Switch back"), run: () => ctx.season.choose("off") }
  );
}

/** The bonus theme that is dressed now. */
let dressed: { theme: string; undress(): void } | null = null;
let watching = false;

function dress(theme: string, edition: BonusEditionId): void {
  if (!watching) {
    watching = true;
    new MutationObserver(() => {
      if (!dressed || dressed.theme === root.dataset["theme"]) return;
      dressed.undress();
      dressed = null;
    }).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  }
  void BONUS[edition]()
    .then((wear) => {
      // The theme may have changed while its chunk loaded, or have been set again to what it was
      if (root.dataset["theme"] === theme && !dressed) dressed = { theme, undress: wear() };
    })
    .catch(() => undefined);
}

/** What an egg says: the pair that is kept with the first one, how many are left, and the bonus pair with the last. */
function eggFound(ctx: AppContext, edition: Edition, egg: string, greeting: string | null): void {
  const { tr } = ctx;
  const kept = unlockEdition(ctx.storage, edition.id);
  const eggs = findEgg(ctx.storage, edition, egg);
  const bonus = eggs?.fresh && eggs.left === 0 ? edition.bonus : undefined;
  const said: string[] = [];
  if (kept) said.push(tr.pick(`你找到了彩蛋。${themeNames(tr.locale, edition)}已收进主题库，以后一直能用。`, `You found it. ${themeNames(tr.locale, edition)} are now in your themes for good.`));
  else if (greeting && !bonus) said.push(greeting);
  if (bonus) said.push(tr.pick(`彩蛋找齐了，${themeNames(tr.locale, bonus)}也收进了主题库，以后一直能用。`, `That was the last egg. ${themeNames(tr.locale, bonus)} are now in your themes too, for good.`));
  else if (edition.bonus && eggs && eggs.left > 0) said.push(tr.pick(`还藏着 ${eggs.left} 个彩蛋，找齐有惊喜。`, `${eggs.left} more hidden. Find them all for a surprise.`));
  if (said.length === 0) return;
  const show = { label: tr.pick("去看看", "Show me"), run: () => document.querySelector<HTMLElement>('[data-action="open-appearance"]')?.click() };
  ctx.toast(said.join(tr.pick("", " ")), "info", bonus && show);
}

let announced = false;

/** Called whenever a seasonal or bonus theme is put on. */
export function startSeason(ctx: AppContext): void {
  const theme = root.dataset["theme"];
  // The switch in FengSui settings → Appearance, where a decoration can read it
  root.dataset["festiveMotion"] = ctx.prefs.festiveMotion ? "on" : "off";
  const bonus = bonusOf(theme);
  if (theme && bonus) return dress(theme, bonus.id);
  const edition = editionOf(theme);
  if (!edition) return;
  if (!announced) {
    announced = true;
    // Not over the sign-in page
    const stop = ctx.onTick(() => {
      if (byId("appView").classList.contains("hidden")) return;
      stop();
      announce(ctx);
    });
  }
  void EGGS[edition.id]()
    .then((m) => m.hatchEggs(ctx, (egg, greeting) => eggFound(ctx, edition, egg, greeting)))
    .catch(() => undefined);
}
