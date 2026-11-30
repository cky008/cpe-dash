/**
 * Zero-dependency locale manager for the dashboard. Dictionaries are typed TS objects, so a key
 * missing from either language fails `npm run typecheck`; switching locale notifies listeners and
 * never reloads the page.
 */

export type Locale = "zh-CN" | "en";

export const LOCALES: ReadonlyArray<Locale> = ["zh-CN", "en"];

export type MessageParams = Readonly<Record<string, string | number>>;

export function isLocale(value: unknown): value is Locale {
  return value === "zh-CN" || value === "en";
}

/**
 * Linear `{name}` substitution without regular expressions (no backtracking on long templates).
 * Unknown placeholders stay literal so a missing parameter is visible instead of silently empty.
 */
export function interpolate(template: string, params?: MessageParams): string {
  if (!params) return template;
  let out = "";
  let cursor = 0;
  while (cursor < template.length) {
    const open = template.indexOf("{", cursor);
    if (open < 0) break;
    const close = template.indexOf("}", open + 1);
    if (close < 0) break;
    const name = template.slice(open + 1, close);
    out += template.slice(cursor, open);
    out += Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : `{${name}}`;
    cursor = close + 1;
  }
  return out + template.slice(cursor);
}

/**
 * The template of a sentence: one that says a single number (`{count} cells`) takes its `<key>_one`
 * entry, where the dictionary has one, when the locale's rules read that number as singular
 * ("1 cell", not "1 cells"). Chinese has no singular, so it never does.
 */
export function pluralTemplate<K extends string>(dict: Readonly<Partial<Record<K, string>>> | undefined, locale: Locale, key: K, params?: MessageParams): string | undefined {
  const numbers = params ? Object.values(params).filter((value): value is number => typeof value === "number") : [];
  const [count] = numbers;
  const one = numbers.length === 1 && count !== undefined && new Intl.PluralRules(locale).select(count) === "one" ? dict?.[`${key}_one` as K] : undefined;
  return one ?? dict?.[key];
}

/** An entry of a dictionary, in the singular where it says one (see `pluralTemplate`); an unknown key shows as itself. */
export function translate<K extends string>(dict: Readonly<Partial<Record<K, string>>> | undefined, locale: Locale, key: K, params?: MessageParams): string {
  return interpolate(pluralTemplate(dict, locale, key, params) ?? key, params);
}

/**
 * A saved choice wins; otherwise any Chinese browser language picks zh-CN, everything else English.
 * zh-TW and zh-HK read the simplified dictionary on purpose: there is no traditional one, and a
 * Chinese reader gets on with simplified text better than with English. The appearance dialog's
 * language row names both languages (语言 / Language), so anyone can switch.
 */
export function detectLocale(saved: string | null, browserLanguages: ReadonlyArray<string>): Locale {
  if (isLocale(saved)) return saved;
  for (const lang of browserLanguages) {
    const lower = lang.toLowerCase();
    if (lower.startsWith("zh")) return "zh-CN";
    if (lower.startsWith("en")) return "en";
  }
  return "en";
}

/**
 * Dictionaries load per locale (the dashboard fetches the inactive language only when switching),
 * so `setLocale` accepts only a locale whose dictionary was added.
 */
export class Translator<K extends string> {
  readonly #dicts = new Map<Locale, Readonly<Record<K, string>>>();
  readonly #listeners = new Set<(locale: Locale) => void>();
  #locale: Locale;

  constructor(locale: Locale, dict: Readonly<Record<K, string>>) {
    this.#dicts.set(locale, dict);
    this.#locale = locale;
  }

  get locale(): Locale {
    return this.#locale;
  }

  has(locale: Locale): boolean {
    return this.#dicts.has(locale);
  }

  add(locale: Locale, dict: Readonly<Record<K, string>>): void {
    this.#dicts.set(locale, dict);
  }

  t(key: K, params?: MessageParams): string {
    // A key read from markup (`data-i18n`) may be unknown at runtime: show it rather than throw
    return translate(this.#dicts.get(this.#locale), this.#locale, key, params);
  }

  /** The template of an entry of a panel's own dictionary in this locale, in the singular where it says one. */
  template<D extends string>(dict: Readonly<Record<D, string>>, key: D, params?: MessageParams): string {
    return pluralTemplate(dict, this.#locale, key, params) ?? key;
  }

  /** Pick the payload field for the current locale (the daemon sends `messageZh` / `messageEn` pairs). */
  pick(zh: string, en: string): string {
    return this.#locale === "zh-CN" ? zh || en : en || zh;
  }

  /** Returns `true` when the locale changed (listeners run only then); unknown dictionaries are refused. */
  setLocale(locale: Locale): boolean {
    if (locale === this.#locale || !this.#dicts.has(locale)) return false;
    this.#locale = locale;
    for (const listener of [...this.#listeners]) listener(locale);
    return true;
  }

  onChange(listener: (locale: Locale) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
}
