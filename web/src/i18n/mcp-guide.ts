import type { Locale } from "../core/i18n.ts";
import * as en from "./panels-en.ts";
import * as zh from "./panels-zh-CN.ts";

/** Both languages together for translation checks. A page imports just the active one. */
export type McpGuideTextKey = keyof typeof zh.guide;
export const MCP_GUIDE_TEXT: Readonly<Record<Locale, typeof zh.guide>> = { "zh-CN": zh.guide, en: en.guide };
