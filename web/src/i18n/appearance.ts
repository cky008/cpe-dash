import type { Locale } from "../core/i18n.ts";
import * as en from "./panels-en.ts";
import * as zh from "./panels-zh-CN.ts";

/** Both languages together for translation checks. A page imports just the active one. */
export type AppearanceTextKey = keyof typeof zh.appearance;
export const APPEARANCE_TEXT: Readonly<Record<Locale, typeof zh.appearance>> = { "zh-CN": zh.appearance, en: en.appearance };
export { ACCENT_NAMES, THEME_NAMES, FAMILY_NAMES } from "./theme-names.ts";
