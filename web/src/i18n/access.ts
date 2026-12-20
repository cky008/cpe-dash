import type { Locale } from "../core/i18n.ts";
import * as en from "./panels-en.ts";
import * as zh from "./panels-zh-CN.ts";

/** Both languages together for translation checks. A page imports just the active one. */
export type AccessTextKey = keyof typeof zh.access;
export const ACCESS_TEXT: Readonly<Record<Locale, typeof zh.access>> = { "zh-CN": zh.access, en: en.access };
export const ACCESS_ERRORS: Readonly<Record<Locale, typeof zh.accessErrors>> = { "zh-CN": zh.accessErrors, en: en.accessErrors };
