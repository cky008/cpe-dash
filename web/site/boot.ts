import { applySiteTheme, resolveSiteTheme, storedSiteTheme } from "./theme.ts";

/*
 * Pre-paint script of the documentation site, loaded as a classic blocking script in <head> (CSP forbids
 * inline scripts): applies the reader's theme before the first frame, so a choice that differs from the
 * system shows no flash of the other theme.
 */
applySiteTheme(
  document.documentElement,
  document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'),
  resolveSiteTheme(
    storedSiteTheme(() => window.localStorage),
    window.matchMedia("(prefers-color-scheme: dark)").matches,
  ),
);
