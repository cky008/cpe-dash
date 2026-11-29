/**
 * The documentation site's light / dark theme, shared by the pre-paint script (web/site/boot.ts), which
 * applies it before the first frame, and the page script's toggle (web/site/main.ts).
 */

export type SiteTheme = "light" | "dark";

/** Where the reader's choice is kept. */
export const THEME_KEY = "fengsui-site-theme";

/** Each theme's page background (docs/site/site.css `--bg`), for the browser's toolbar. */
export const THEME_COLORS: Readonly<Record<SiteTheme, string>> = { light: "#fbfbfd", dark: "#0b0d10" };

export function resolveSiteTheme(stored: string | null, systemDark: boolean): SiteTheme {
  if (stored === "light" || stored === "dark") return stored;
  return systemDark ? "dark" : "light";
}

/** The reader's saved choice; `null` with none, or where storage is blocked. */
export function storedSiteTheme(storage: () => Pick<Storage, "getItem">): string | null {
  try {
    return storage().getItem(THEME_KEY);
  } catch {
    return null;
  }
}

/**
 * Sets the page's theme and both `theme-color` metas (one per system scheme) to its background, so the
 * toolbar matches a choice that differs from the system.
 */
export function applySiteTheme(root: { dataset: Record<string, string | undefined> }, metas: Iterable<{ content: string }>, theme: SiteTheme): void {
  root.dataset["theme"] = theme;
  for (const meta of metas) meta.content = THEME_COLORS[theme];
}
