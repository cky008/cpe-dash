import { type Preferences, applyAppearance } from "../core/prefs.ts";
import { type SeasonView, seasonalAppearance } from "../core/seasonal.ts";
import { syncThemeColor } from "../core/theme-color.ts";

const darkQuery = (): MediaQueryList => window.matchMedia("(prefers-color-scheme: dark)");

type ThemePrefs = Pick<Preferences, "theme" | "dayTheme" | "nightTheme" | "followSystem" | "accent" | "accentColor" | "customTheme">;

/** Put the preferred theme (or the seasonal one over it), accent and custom colours on `<html>` (boot.ts did the same before first paint). */
export function applyTheme(prefs: ThemePrefs, animate: boolean, season: SeasonView): void {
  const root = document.documentElement;
  if (animate) {
    root.classList.add("theme-transition");
    setTimeout(() => root.classList.remove("theme-transition"), 380);
  }
  applyAppearance(root, seasonalAppearance(prefs, darkQuery().matches, season));
  // A custom property is not transitioned: this is the new theme's background at once
  syncThemeColor(document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'), getComputedStyle(root).getPropertyValue("--page-bg"));
}

export function systemIsDark(): boolean {
  return darkQuery().matches;
}

/**
 * Switch between the day and night themes with the system while "follow system" is on.
 * The listener keeps this `prefs` object: the appearance settings change it in place (Object.assign),
 * so a change reaches it. Replacing the object instead would leave the listener on the old one (B22).
 */
export function watchSystemTheme(prefs: ThemePrefs, season: () => SeasonView, onChange?: () => void): void {
  darkQuery().addEventListener("change", () => {
    if (!prefs.followSystem) return;
    applyTheme(prefs, true, season());
    onChange?.();
  });
}
