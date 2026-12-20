import type { Locale } from "../core/i18n.ts";
import * as en from "./panels-en.ts";
import * as zh from "./panels-zh-CN.ts";

/** Both languages together for translation checks. A page imports just the active one. */
export type CellularTextKey = keyof typeof zh.cellular;
export const CELLULAR_TEXT: Readonly<Record<Locale, typeof zh.cellular>> = { "zh-CN": zh.cellular, en: en.cellular };
