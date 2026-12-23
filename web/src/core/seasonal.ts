import {
  type Appearance,
  type CustomTheme,
  DEFAULT_PREFERENCES,
  type KeyValueStorage,
  type Preferences,
  THEME_META,
  type ThemeId,
  resolveAppearance,
  themeScheme,
} from "./prefs.ts";
import { yearTemplatePicker } from "./year-season.ts";

/**
 * Seasonal themes. During a festival its themes lie over the person's own: the dark one over a dark theme, the light
 * one over a light one, with their own colours. Nothing the person chose is changed, so their look is back when the
 * festival is over, or as soon as they switch back. Whoever finds the hidden easter egg keeps the themes for good.
 *
 * A festival comes in yearly editions, chosen as the annual report chooses its design: the year's own one, or an
 * earlier one drawn once and remembered. The boot script asks here before the first frame, so keep this small.
 * Everything is kept in this browser, next to the theme preferences.
 */

/** [month, day] in local time. */
type Day = readonly [number, number];
/** First and last day, both included. A last day before the first is in the next year. */
export interface Span {
  from: Day;
  to: Day;
}
/** The same days every year, or a date table for a festival that moves: a year it does not list has none. */
export type Festival = { id: string } & ({ yearly: Span } | { dates: Readonly<Record<number, Span>> });

export interface Edition {
  id: string;
  festival: string;
  year: number;
  light: ThemeId;
  dark: ThemeId;
  /** The easter eggs a person can find. Finding any keeps the pair; do not add to a released edition's, or it would take back a bonus. */
  eggs: ReadonlyArray<string>;
  /** A second pair, listed for good once every egg is found. It never goes on by itself. */
  bonus?: { light: ThemeId; dark: ThemeId };
}

const CHRISTMAS = { id: "christmas", yearly: { from: [12, 24], to: [1, 1] } } as const satisfies Festival;
export const FESTIVALS = [CHRISTMAS] as const satisfies ReadonlyArray<Festival>;
export const EDITIONS = [
  { id: "christmas-2026", festival: "christmas", year: 2026, light: "fengsui-xuejian", dark: "fengsui-dongqing", eggs: ["snow", "sleigh"], bonus: { light: "fengsui-jiangbing", dark: "fengsui-lubian" } },
] as const satisfies ReadonlyArray<Edition>;
export type FestivalId = (typeof FESTIVALS)[number]["id"];
export type EditionId = (typeof EDITIONS)[number]["id"];
type BonusEdition = Extract<(typeof EDITIONS)[number], { bonus: unknown }>;
export type BonusEditionId = BonusEdition["id"];
export type EggOf<Id extends EditionId> = Extract<(typeof EDITIONS)[number], { id: Id }>["eggs"][number];

/** Every festival with its editions; tests bring their own. */
export interface Calendar {
  festivals: ReadonlyArray<Festival>;
  editions: ReadonlyArray<Edition>;
}
const CALENDAR: Calendar = { festivals: FESTIVALS, editions: EDITIONS };

export interface Season {
  /** `<festival>-<year>`, by the year it began in. */
  key: string;
  start: Date;
  lastDay: Date;
  edition: Edition;
}

function seasonIn(festival: Festival, year: number): { start: Date; lastDay: Date } | null {
  const span = "yearly" in festival ? festival.yearly : festival.dates[year];
  if (!span) return null;
  const [[month, day], [endMonth, endDay]] = [span.from, span.to];
  const wraps = endMonth * 100 + endDay < month * 100 + day;
  return { start: new Date(year, month - 1, day), lastDay: new Date(wraps ? year + 1 : year, endMonth - 1, endDay) };
}

/** The year of the festival a date falls in (1 January 2027 is still Christmas 2026), or null. */
export function festivalYear(festival: Festival, date: Date): number | null {
  const today = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  for (const year of [date.getFullYear(), date.getFullYear() - 1]) {
    const season = seasonIn(festival, year);
    if (season && today >= season.start.getTime() && today <= season.lastDay.getTime()) return year;
  }
  return null;
}

/** The festival on today with the edition it shows; of two at once, the one that began first. */
function seasonOn(storage: KeyValueStorage, date: Date, { festivals, editions }: Calendar, draw?: () => number): Season | null {
  const on: Season[] = [];
  for (const festival of festivals) {
    const year = festivalYear(festival, date);
    const days = year === null ? null : seasonIn(festival, year);
    if (year === null || !days) continue;
    const own = editions.filter((edition) => edition.festival === festival.id);
    const edition = yearTemplatePicker(own, storage, draw, `fengsui.seasonEdition.${festival.id}.`)(year);
    if (edition) on.push({ key: `${festival.id}-${year}`, ...days, edition });
  }
  return on.sort((a, b) => a.start.getTime() - b.start.getTime())[0] ?? null;
}

export const SEASON_KEYS = { unlocked: "fengsui.unlockedThemes", choice: "fengsui.season", noticed: "fengsui.seasonNoticed", found: "fengsui.foundEggs" } as const;

/**
 * `off` keeps the person's own look for this season; a theme shows that one of the pair whatever their own look is;
 * `null` lets the pair follow their own light or dark.
 */
export type SeasonChoice = "off" | ThemeId | null;

export interface SeasonView {
  season: Season | null;
  /** Editions kept for good. */
  unlocked: ReadonlyArray<string>;
  /** Editions with every egg found: their bonus pair is listed. */
  complete: ReadonlyArray<string>;
  choice: SeasonChoice;
}

function read(storage: Pick<KeyValueStorage, "getItem">, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function write(storage: KeyValueStorage, key: string, value: string): boolean {
  try {
    storage.setItem(key, value);
  } catch {
    return false;
  }
  return !storage.temporary && read(storage, key) === value;
}

const readList = (storage: KeyValueStorage, key: string): string[] => read(storage, key)?.split(",").filter(Boolean) ?? [];
const eggsLeft = (found: ReadonlyArray<string>, { id, eggs }: Pick<Edition, "id" | "eggs">): number => eggs.filter((egg) => !found.includes(`${id}:${egg}`)).length;

/**
 * The stored choice for this season. A bare `off`, without a season, holds for all of them: it is what the browser
 * tests and the screenshot scripts set (scripts/cdp.ts), so the date never changes what they see.
 */
function choiceFor(raw: string | null, season: Season | null): SeasonChoice {
  if (raw === "off") return "off";
  if (!season || !raw?.startsWith(`${season.key}:`)) return null;
  const value = raw.slice(season.key.length + 1);
  return value === "off" || value === season.edition.dark || value === season.edition.light ? value : null;
}

export function seasonView(storage: KeyValueStorage, today: Date, calendar = CALENDAR, draw?: () => number): SeasonView {
  const season = seasonOn(storage, today, calendar, draw);
  const found = readList(storage, SEASON_KEYS.found);
  const complete = calendar.editions.filter((edition) => eggsLeft(found, edition) === 0).map(({ id }) => id);
  return { season, unlocked: readList(storage, SEASON_KEYS.unlocked), complete, choice: choiceFor(read(storage, SEASON_KEYS.choice), season) };
}

/** Remember the choice until the season is over. False when this browser cannot. */
export function saveSeasonChoice(storage: KeyValueStorage, season: Season, choice: SeasonChoice): boolean {
  return write(storage, SEASON_KEYS.choice, `${season.key}:${choice ?? "auto"}`);
}

/** Keep an edition for good. False when it was kept already, or when this browser cannot remember it. */
export function unlockEdition(storage: KeyValueStorage, id: string): boolean {
  const kept = readList(storage, SEASON_KEYS.unlocked);
  return !kept.includes(id) && write(storage, SEASON_KEYS.unlocked, [...kept, id].join(","));
}

/** Note an egg as found: whether it is a new one, and how many of the edition's are still hidden. Null when this browser cannot remember it. */
export function findEgg(storage: KeyValueStorage, edition: Pick<Edition, "id" | "eggs">, egg: string): { fresh: boolean; left: number } | null {
  const found = readList(storage, SEASON_KEYS.found);
  const entry = `${edition.id}:${egg}`;
  const fresh = !found.includes(entry);
  if (fresh && !write(storage, SEASON_KEYS.found, [...found, entry].join(","))) return null;
  return { fresh, left: eggsLeft([...found, entry], edition) };
}

/** True the first time it is asked in a season: the notice that the themes are on is shown once. */
export function noticeSeason(storage: KeyValueStorage, season: Season): boolean {
  if (read(storage, SEASON_KEYS.noticed) === season.key) return false;
  write(storage, SEASON_KEYS.noticed, season.key);
  return true;
}

/** The edition whose main pair a theme belongs to: the one that goes over the person's own, with the eggs and the decorations. */
export function editionOf(theme: string | undefined): (typeof EDITIONS)[number] | undefined {
  return EDITIONS.find((edition) => edition.light === theme || edition.dark === theme);
}

/** The edition whose bonus pair a theme belongs to. */
export function bonusOf(theme: string | undefined): BonusEdition | undefined {
  return EDITIONS.find((edition): edition is BonusEdition => "bonus" in edition && (edition.bonus.light === theme || edition.bonus.dark === theme));
}

/** Whether the picker lists a theme today: every ordinary one, a seasonal one in its season or once kept, and a bonus one once every egg is found. */
export function themeOffered(theme: ThemeId, view: SeasonView): boolean {
  const bonus = bonusOf(theme);
  if (bonus) return view.complete.includes(bonus.id);
  const id = editionOf(theme)?.id;
  return id === undefined || id === view.season?.edition.id || view.unlocked.includes(id);
}

/** Offered only for now: the picker marks it. */
export function themeLimited(theme: ThemeId, view: SeasonView): boolean {
  const id = editionOf(theme)?.id;
  return id !== undefined && id === view.season?.edition.id && !view.unlocked.includes(id);
}

/**
 * The seasonal theme that lies over `own` today, or null. A look that is this festival's already (one of a pair that
 * was kept, or a bonus theme) is left as it is, so nobody who wears Fireside all year is moved to Holly on
 * 24 December. Only a design made for this year goes over it too: it is new, and one click brings the old one back.
 */
export function seasonalTheme(own: ThemeId, custom: Pick<CustomTheme, "scheme">, { season, choice }: SeasonView): ThemeId | null {
  if (!season || choice === "off") return null;
  if (choice) return choice;
  const { edition } = season;
  const worn = editionOf(own) ?? bonusOf(own);
  const fresh = edition.id !== worn?.id && edition.year === season.start.getFullYear();
  return worn?.festival === edition.festival && !fresh ? null : edition[themeScheme(own, custom)];
}

/** What `<html>` carries today: the person's own look, or the seasonal theme over it in its own colours. */
export function seasonalAppearance(prefs: Parameters<typeof resolveAppearance>[0], systemDark: boolean, view: SeasonView): Appearance {
  const own = resolveAppearance(prefs, systemDark);
  const theme = seasonalTheme(own.theme, prefs.customTheme, view);
  return theme ? { ...own, theme, scheme: themeScheme(theme, prefs.customTheme), accent: "default" } : own;
}

/** Freshly loaded preferences, in place: a saved seasonal theme that is no longer offered gives way to the default of its side. */
export function settlePreferences<P extends Pick<Preferences, "theme" | "dayTheme" | "nightTheme">>(prefs: P, view: SeasonView): P {
  for (const slot of ["theme", "dayTheme", "nightTheme"] as const) {
    if (themeOffered(prefs[slot], view)) continue;
    prefs[slot] = THEME_META[prefs[slot]].scheme === "dark" ? DEFAULT_PREFERENCES.nightTheme : DEFAULT_PREFERENCES.dayTheme;
  }
  return prefs;
}

/** Whether a festival's moving background is drawn: the person's switch, and never over the system's reduced motion. */
export function festiveMotionOn(wanted: boolean, reducedMotion: boolean): boolean {
  return wanted && !reducedMotion;
}

export type EggPreview = "fast" | "reset";

/** `?eggs=fast` and `?eggs=reset`, in the online demo only: on a real console the address changes nothing. */
export function eggPreview(search: string, demo: boolean): EggPreview | null {
  const value = demo ? new URLSearchParams(search).get("eggs") : null;
  return value === "fast" || value === "reset" ? value : null;
}

/** Today, or in a preview the first day of the newest edition. */
export function seasonDay(now: number, preview: EggPreview | null): Date {
  const newest = EDITIONS[EDITIONS.length - 1];
  const festival = FESTIVALS.find(({ id }) => id === newest?.festival);
  return (preview && newest && festival && seasonIn(festival, newest.year)?.start) || new Date(now);
}
