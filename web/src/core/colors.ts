/**
 * sRGB helpers for the user-picked colours of the custom theme and accent (`<input type="color">`
 * values): validation, WCAG contrast, and which text colour reads on a given fill.
 */

/** Text colours put on a user-picked fill. */
export const LIGHT_TEXT = "#ffffff";
export const DARK_TEXT = "#15171a";

/** `#rrggbb` in lower case, or `null` for anything else (named colours, `#rgb`, alpha). */
export function normalizeHex(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const match = /^#?([0-9a-f]{6})$/i.exec(raw.trim());
  return match?.[1] ? `#${match[1].toLowerCase()}` : null;
}

function linear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2 relative luminance of a `#rrggbb` colour (0 black … 1 white). */
export function relativeLuminance(hex: string): number {
  const value = normalizeHex(hex);
  if (!value) return 0;
  const n = Number.parseInt(value.slice(1), 16);
  return 0.2126 * linear((n >> 16) & 255) + 0.7152 * linear((n >> 8) & 255) + 0.0722 * linear(n & 255);
}

/** WCAG 2 contrast ratio (1 … 21). */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** White or near-black text, whichever contrasts more with `fill`. */
export function readableOn(fill: string): string {
  return contrastRatio(fill, LIGHT_TEXT) >= contrastRatio(fill, DARK_TEXT) ? LIGHT_TEXT : DARK_TEXT;
}

/** A custom theme's colours, as far as the checks below need them. */
export interface CustomColours {
  scheme: "light" | "dark";
  background: string;
  text: string;
  primary: string;
}

/** Text on the background below this leaves the muted (two-thirds ink) text under 4.5:1. */
export const CUSTOM_TEXT_MIN = 7;
/** The primary is used as text (section heads, links): below this it does not read on the background. */
export const CUSTOM_PRIMARY_MIN = 3;
/** Backgrounds darker than this read as dark: the status and signal colours of the light scheme do not show on them. */
const DARK_BACKGROUND = 0.18;

export type CustomThemeIssue = { kind: "scheme"; suggest: "light" | "dark" } | { kind: "text"; ratio: number } | { kind: "primary"; ratio: number };

/** What would make a custom theme hard to read, worst first: a light/dark mode that does not match the background, weak text, a primary that does not read. */
export function customThemeIssues(colours: CustomColours): CustomThemeIssue[] {
  const issues: CustomThemeIssue[] = [];
  const darkBackground = relativeLuminance(colours.background) < DARK_BACKGROUND;
  if (darkBackground !== (colours.scheme === "dark")) issues.push({ kind: "scheme", suggest: darkBackground ? "dark" : "light" });
  const text = contrastRatio(colours.background, colours.text);
  if (text < CUSTOM_TEXT_MIN) issues.push({ kind: "text", ratio: text });
  const primary = contrastRatio(colours.background, colours.primary);
  if (primary < CUSTOM_PRIMARY_MIN) issues.push({ kind: "primary", ratio: primary });
  return issues;
}
