import type { Locale } from "../core/i18n.ts";
import { en } from "./settings-en.ts";
import { type SettingsTextKey, zh } from "./settings-zh-CN.ts";

export type { SettingsTextKey };
export type SettingsDictionary = Readonly<Record<SettingsTextKey, string>>;

/** Both together for the translation checks. The console imports only the active language. */
export const SETTINGS_TEXT: Readonly<Record<Locale, SettingsDictionary>> = { "zh-CN": zh, en };
