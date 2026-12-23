import { type CustomTheme, DEFAULT_CUSTOM_THEMES, type Preferences, THEMES, THEME_META, type ThemeId, type ThemeScheme, effectiveTheme } from "./prefs.ts";
import { type SeasonChoice, type SeasonView, editionOf, seasonalTheme } from "./seasonal.ts";

/**
 * What the appearance dialog's controls change, as pure functions over the preferences: the picker
 * edits the day or night theme while following the system and the fixed theme otherwise.
 */

export type ThemeSlot = "day" | "night";
export type ThemeChoice = Pick<Preferences, "theme" | "dayTheme" | "nightTheme" | "followSystem">;

/** Palettes grouped as the picker lists them; built-in order follows `THEMES`. `offered` leaves out seasonal ones that are not on. */
export function themeGroups(offered: (id: ThemeId) => boolean): { light: ThemeId[]; dark: ThemeId[]; custom: ThemeId[] } {
  return {
    light: THEMES.filter((id) => THEME_META[id].scheme === "light" && offered(id)),
    dark: THEMES.filter((id) => THEME_META[id].scheme === "dark" && offered(id)),
    custom: THEMES.filter((id) => THEME_META[id].scheme === null),
  };
}

/** The theme a click in the picker would replace. */
export function selectedTheme(prefs: ThemeChoice, slot: ThemeSlot): ThemeId {
  if (!prefs.followSystem) return prefs.theme;
  return slot === "day" ? prefs.dayTheme : prefs.nightTheme;
}

/** The preference a picked theme lands in. */
export function chooseTheme(prefs: ThemeChoice, slot: ThemeSlot, id: ThemeId): Partial<ThemeChoice> {
  if (!prefs.followSystem) return { theme: id };
  return slot === "day" ? { dayTheme: id } : { nightTheme: id };
}

/** The theme the picker shows as chosen for a slot: the seasonal one while it lies over the person's own. */
export function shownTheme(prefs: ThemeChoice & Pick<Preferences, "customTheme">, slot: ThemeSlot, view: SeasonView): ThemeId {
  const own = selectedTheme(prefs, slot);
  return seasonalTheme(own, prefs.customTheme, view) ?? own;
}

/**
 * What a click on a theme does: the preferences it changes, and during a season whether the seasonal themes stay on
 * (`undefined`: no season, nothing to say). A seasonal theme that is only on loan is never saved as the person's own.
 */
export function pickTheme(prefs: ThemeChoice & Pick<Preferences, "customTheme">, slot: ThemeSlot, id: ThemeId, view: SeasonView): { changes: Partial<ThemeChoice>; season?: SeasonChoice } {
  const edition = view.season?.edition.id;
  if (edition === undefined) return { changes: chooseTheme(prefs, slot, id) };
  if (editionOf(id)?.id !== edition) return { changes: chooseTheme(prefs, slot, id), season: "off" };
  if (view.unlocked.includes(edition)) return { changes: chooseTheme(prefs, slot, id), season: null };
  // The one that matches their own light or dark simply goes on following it
  const follows = seasonalTheme(selectedTheme(prefs, slot), prefs.customTheme, { ...view, choice: null }) === id;
  return { changes: {}, season: follows ? null : id };
}

/**
 * Turning "follow system" off keeps whatever is on screen as the fixed theme, so the page does not
 * jump; turning it on returns to the saved day / night pair.
 */
export function setFollowSystem(prefs: ThemeChoice, follow: boolean, systemDark: boolean): Partial<ThemeChoice> {
  if (follow) return { followSystem: true };
  return { followSystem: false, theme: effectiveTheme(prefs, systemDark) };
}

/** The slot to edit first: the one the system shows right now. */
export function currentSlot(systemDark: boolean): ThemeSlot {
  return systemDark ? "night" : "day";
}

/**
 * Flip the custom theme's side. Untouched defaults move to the other side's defaults; colours the
 * user picked are kept.
 */
export function switchCustomScheme(custom: CustomTheme, scheme: ThemeScheme): CustomTheme {
  if (custom.scheme === scheme) return custom;
  const old = DEFAULT_CUSTOM_THEMES[custom.scheme];
  const untouched = custom.background === old.background && custom.text === old.text && custom.primary === old.primary;
  return untouched ? { ...DEFAULT_CUSTOM_THEMES[scheme] } : { ...custom, scheme };
}
