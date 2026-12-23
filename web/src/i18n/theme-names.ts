import type { Locale } from "../core/i18n.ts";
import type { BonusEditionId, FestivalId } from "../core/seasonal.ts";
import type { AccentId, ThemeFamily, ThemeId } from "../core/prefs.ts";

export const THEME_NAMES: Readonly<Record<Locale, Readonly<Record<ThemeId, string>>>> = {
  "zh-CN": {
    "fengsui-sujian": "素笺",
    "fengsui-yuebai": "月白",
    "fengsui-tianqing": "天青",
    "fengsui-sakura": "樱",
    "fengsui-wakatake": "若竹",
    "fengsui-suzhi": "素纸",
    "fengsui-chenxi": "晨曦",
    "fengsui-xuejian": "雪笺",
    "fengsui-jiangbing": "姜饼",
    "fengsui-sujian-ye": "素笺·夜",
    "fengsui-sumi": "墨",
    "fengsui-dailan": "黛蓝",
    "fengsui-konruri": "绀琉璃",
    "fengsui-yozakura": "夜樱",
    "fengsui-jiye": "极夜",
    "fengsui-ziming": "紫溟",
    "fengsui-dongqing": "冬青",
    "fengsui-lubian": "炉边",
    "fengsui-custom": "自定义",
  },
  en: {
    "fengsui-sujian": "Sujian",
    "fengsui-yuebai": "Moon White",
    "fengsui-tianqing": "Celadon",
    "fengsui-sakura": "Sakura",
    "fengsui-wakatake": "Wakatake",
    "fengsui-suzhi": "Paper",
    "fengsui-chenxi": "Dawn",
    "fengsui-xuejian": "Snow Letter",
    "fengsui-jiangbing": "Gingerbread",
    "fengsui-sujian-ye": "Sujian Night",
    "fengsui-sumi": "Sumi",
    "fengsui-dailan": "Indigo Ink",
    "fengsui-konruri": "Konruri",
    "fengsui-yozakura": "Yozakura",
    "fengsui-jiye": "Polar Night",
    "fengsui-ziming": "Violet Abyss",
    "fengsui-dongqing": "Holly",
    "fengsui-lubian": "Fireside",
    "fengsui-custom": "Custom",
  },
};

export const FAMILY_NAMES: Readonly<Record<Locale, Readonly<Record<ThemeFamily, string>>>> = {
  "zh-CN": { classic: "cpe-sms 原版", china: "中国传统色", japan: "日本传统色", fengsui: "烽燧", custom: "你的配色" },
  en: { classic: "from cpe-sms", china: "Chinese colours", japan: "Japanese colours", fengsui: "FengSui", custom: "Your colours" },
};

export const ACCENT_NAMES: Readonly<Record<Locale, Readonly<Record<AccentId, string>>>> = {
  "zh-CN": {
    default: "随主题",
    sky: "湖蓝",
    cinnabar: "朱砂",
    sakura: "樱",
    amber: "琥珀",
    jade: "松石",
    asagi: "浅葱",
    indigo: "群青",
    violet: "紫藤",
    graphite: "石墨",
    custom: "自定义",
  },
  en: {
    default: "Theme",
    sky: "Lake",
    cinnabar: "Cinnabar",
    sakura: "Sakura",
    amber: "Amber",
    jade: "Jade",
    asagi: "Asagi",
    indigo: "Ultramarine",
    violet: "Wisteria",
    graphite: "Graphite",
    custom: "Custom",
  },
};

export const FESTIVAL_NAMES: Readonly<Record<Locale, Readonly<Record<string, string> & Record<FestivalId, string>>>> = {
  "zh-CN": { christmas: "圣诞" },
  en: { christmas: "Christmas" },
};

/** What each festival, and each edition's bonus pair, calls its moving decoration, for the switch in FengSui settings → Appearance. */
export const FESTIVE_MOTION_NAMES: Readonly<Record<Locale, Readonly<Record<FestivalId | BonusEditionId, string>>>> = {
  "zh-CN": { christmas: "飘雪", "christmas-2026": "动态装饰" },
  en: { christmas: "Falling snow", "christmas-2026": "Moving decorations" },
};
export const FESTIVE_MOTION_HINTS: Readonly<Record<Locale, Readonly<Record<FestivalId | BonusEditionId, string>>>> = {
  "zh-CN": { christmas: "背景里慢慢落下的雪。关掉后主题和其他装饰不变。", "christmas-2026": "会慢慢动的小装饰，比如炉火。关掉后主题和其他装饰不变。" },
  en: { christmas: "Slow snowfall in the background. The theme and other decorations stay.", "christmas-2026": "Decorations that move slowly, such as the fire. The theme and other decorations stay." },
};

/** A day without its year: 1 月 1 日, 1 January. */
export function dayName(locale: Locale, date: Date): string {
  return locale === "en" ? new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" }).format(date) : `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}
