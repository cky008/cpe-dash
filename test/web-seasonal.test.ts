import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { DEFAULT_CUSTOM_THEMES, DEFAULT_PREFERENCES, type KeyValueStorage, type Preferences, THEMES, THEME_META, loadPreferences } from "../web/src/core/prefs.ts";
import {
  type Calendar,
  EDITIONS,
  FESTIVALS,
  SEASON_KEYS,
  type Season,
  bonusOf,
  editionOf,
  eggPreview,
  festivalYear,
  findEgg,
  festiveMotionOn,
  noticeSeason,
  saveSeasonChoice,
  seasonDay,
  seasonView,
  seasonalAppearance,
  settlePreferences,
  themeLimited,
  themeOffered,
  unlockEdition,
} from "../web/src/core/seasonal.ts";
import { pickTheme, shownTheme } from "../web/src/core/theme-choice.ts";
import { SHOWCASE_THEMES } from "../scripts/site-home.ts";

function memory(seed: Record<string, string> = {}): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(seed));
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value), removeItem: (key) => void data.delete(key) };
}
const HOLLY = "fengsui-dongqing";
const SNOW = "fengsui-xuejian";
const GINGERBREAD = "fengsui-jiangbing";
const FIRESIDE = "fengsui-lubian";
/** Both eggs of Christmas 2026. */
const ALL_FOUND = { [SEASON_KEYS.found]: "christmas-2026:snow,christmas-2026:sleigh" };
const KEPT = { [SEASON_KEYS.unlocked]: "christmas-2026" };
/** Local noon, so no time zone moves the date. */
const day = (year: number, month: number, date: number): Date => new Date(year, month - 1, date, 12);
const [christmas] = FESTIVALS;
/** The same pair of themes under editions only these tests know. */
const edition = (festival: string, year: number) => ({ id: `${festival}-${year}`, festival, year, light: SNOW, dark: HOLLY, eggs: ["one"] }) as const;
const YEARS: Calendar = { festivals: FESTIVALS, editions: [edition("christmas", 2026), edition("christmas", 2028), edition("christmas", 2030)] };
/** A made-up festival that moves, with a date table; in 2027 it begins during Christmas. */
const MOVING = { id: "moving", dates: { 2026: { from: [2, 10], to: [2, 20] }, 2027: { from: [12, 28], to: [1, 5] } } } as const;
const TWO: Calendar = { festivals: [MOVING, christmas], editions: [edition("christmas", 2026), edition("moving", 2026)] };

const fixed = (theme: Preferences["theme"], more: Partial<Preferences> = {}): Preferences => ({ ...DEFAULT_PREFERENCES, followSystem: false, theme, ...more });
const look = (prefs: Preferences, storage: KeyValueStorage, date: Date, systemDark = false) => {
  const { theme, scheme, accent } = seasonalAppearance(prefs, systemDark, seasonView(storage, date));
  return [theme, scheme, accent];
};
const season = (storage: KeyValueStorage, date: Date): Season => {
  const on = seasonView(storage, date).season;
  assert.ok(on);
  return on;
};

describe("web core: when a festival is on", () => {
  it("runs Christmas from 24 December to 1 January, both included, and 1 January belongs to the year before", () => {
    const years = [[2026, 12, 23], [2026, 12, 24], [2026, 12, 31], [2027, 1, 1], [2027, 1, 2]].map(([y, m, d]) => festivalYear(christmas, day(y!, m!, d!)));
    assert.deepEqual(years, [null, 2026, 2026, 2026, null]);
    assert.equal(festivalYear(christmas, new Date(2026, 11, 24, 0, 0, 0)), 2026);
    assert.equal(festivalYear(christmas, new Date(2027, 0, 1, 23, 59, 59)), 2026);
  });

  it("reads a moving festival from its table, and has none in a year the table leaves out", () => {
    const years = [[2026, 2, 9], [2026, 2, 10], [2026, 2, 20], [2026, 2, 21], [2027, 2, 15], [2027, 12, 28], [2028, 1, 5], [2028, 2, 15]].map(([y, m, d]) => festivalYear(MOVING, day(y!, m!, d!)));
    assert.deepEqual(years, [null, 2026, 2026, null, null, 2027, 2027, null]);
  });

  it("shows the festival that began first when two overlap, and the other once it is alone", () => {
    const on = (date: Date) => seasonView(memory(), date, TWO).season?.key;
    assert.equal(on(day(2027, 12, 29)), "christmas-2027");
    assert.equal(on(day(2028, 1, 1)), "christmas-2027");
    assert.equal(on(day(2028, 1, 2)), "moving-2027");
  });

  it("keeps each festival's editions, draws and finds apart", () => {
    const storage = memory();
    assert.equal(seasonView(storage, day(2026, 2, 12), TWO).season?.edition.id, "moving-2026");
    assert.equal(unlockEdition(storage, "moving-2026"), true);
    assert.equal(seasonView(storage, day(2026, 12, 25), TWO).season?.edition.id, "christmas-2026");
    assert.deepEqual(seasonView(storage, day(2026, 12, 25), TWO).unlocked, ["moving-2026"]);
    assert.equal(seasonView(storage, day(2027, 12, 25), TWO).season?.edition.id, "christmas-2026");
    assert.equal(seasonView(storage, day(2028, 1, 3), TWO).season?.edition.id, "moving-2026");
    assert.deepEqual([...storage.data.keys()].filter((key) => key.includes("seasonEdition")), ["fengsui.seasonEdition.christmas.2027", "fengsui.seasonEdition.moving.2027"]);
  });
});

describe("web core: yearly editions", () => {
  it("offers 2026's in 2026, and again in 2027 while that year has none of its own", () => {
    const storage = memory();
    for (const date of [day(2026, 12, 25), day(2027, 12, 24), day(2027, 12, 31), day(2028, 1, 1)]) assert.equal(season(storage, date).edition.id, "christmas-2026");
    assert.equal(seasonView(memory(), day(2025, 12, 25)).season, null, "nothing was drawn yet");
  });

  it("offers a year's own edition, and otherwise draws an earlier one once for the whole season", () => {
    const id = (storage: KeyValueStorage, date: Date, draw: () => number) => seasonView(storage, date, YEARS, draw).season?.edition.id;
    assert.equal(id(memory(), day(2028, 12, 24), () => assert.fail()), "christmas-2028");
    const drawn = new Set<string | undefined>();
    for (const draw of [0, 0.4, 0.99]) {
      const storage = memory();
      const first = id(storage, day(2029, 12, 24), () => draw);
      drawn.add(first);
      assert.equal(id(storage, day(2030, 1, 1), () => assert.fail()), first);
    }
    assert.deepEqual(drawn, new Set(["christmas-2026", "christmas-2028"]), "never a later one");
  });

  it("does not share the annual report's remembered draw", () => {
    const storage = memory({ "fengsui.yearTemplate.2029": "2028" });
    assert.equal(seasonView(storage, day(2029, 12, 24), YEARS, () => 0).season?.edition.id, "christmas-2026");
    assert.equal(storage.getItem("fengsui.yearTemplate.2029"), "2028");
  });
});

describe("web core: seasonal themes in the picker", () => {
  for (const [y, m, d, on] of [[2026, 12, 23, false], [2026, 12, 24, true], [2026, 12, 31, true], [2027, 1, 1, true], [2027, 1, 2, false]] as const) {
    it(`on ${y}-${m}-${d}: ${on ? "offered to everyone, marked until found" : "offered only once found"}`, () => {
      const locked = seasonView(memory(), day(y, m, d));
      const kept = seasonView(memory(KEPT), day(y, m, d));
      for (const id of [HOLLY, SNOW] as const) {
        assert.deepEqual([themeOffered(id, locked), themeLimited(id, locked)], [on, on]);
        assert.deepEqual([themeOffered(id, kept), themeLimited(id, kept)], [true, false]);
      }
      for (const id of THEMES.filter((theme) => !editionOf(theme) && !bonusOf(theme))) assert.deepEqual([themeOffered(id, locked), themeLimited(id, locked)], [true, false]);
    });
  }

  it("lists each edition's themes on the side they say, and none in the documentation's showcase", () => {
    for (const { light, dark, festival, bonus } of EDITIONS) {
      for (const pair of [{ light, dark }, bonus]) assert.deepEqual([THEME_META[pair.light].scheme, THEME_META[pair.dark].scheme], ["light", "dark"]);
      assert.ok(FESTIVALS.some(({ id }) => id === festival));
    }
    assert.deepEqual(SHOWCASE_THEMES.filter((id) => editionOf(id) ?? bonusOf(id)), []);
  });
});

describe("web core: the season over the person's own theme", () => {
  const eve = day(2026, 12, 24);

  it("follows their light or dark, in its own colours, and leaves what they chose alone", () => {
    const dark = fixed("fengsui-jiye", { accent: "cinnabar" });
    assert.deepEqual(look(dark, memory(), eve), [HOLLY, "dark", "default"]);
    assert.deepEqual([dark.theme, dark.accent], ["fengsui-jiye", "cinnabar"]);
    assert.deepEqual(look(fixed("fengsui-sakura"), memory(), eve), [SNOW, "light", "default"]);
    assert.deepEqual(look(fixed("fengsui-custom", { customTheme: { ...DEFAULT_CUSTOM_THEMES.dark } }), memory(), eve), [HOLLY, "dark", "default"]);
    assert.deepEqual([false, true].map((system) => look(DEFAULT_PREFERENCES, memory(), eve, system)[0]), [SNOW, HOLLY]);
  });

  it("is gone when the season is over", () => {
    const prefs = fixed("fengsui-jiye", { accent: "cinnabar" });
    for (const date of [day(2026, 12, 23), day(2027, 1, 2)]) assert.deepEqual(look(prefs, memory(), date), ["fengsui-jiye", "dark", "cinnabar"]);
  });

  it("stays away for the season once another theme is picked, and is back the next year", () => {
    for (const id of ["fengsui-sakura", "fengsui-jiye"] as const) {
      const storage = memory();
      const prefs = fixed("fengsui-jiye");
      const picked = pickTheme(prefs, "day", id, seasonView(storage, eve));
      assert.deepEqual(picked, { changes: { theme: id }, season: "off" });
      assert.equal(saveSeasonChoice(storage, season(storage, eve), "off"), true);
      const after = { ...prefs, ...picked.changes };
      for (const date of [eve, day(2027, 1, 1), day(2027, 6, 1)]) assert.equal(look(after, storage, date)[0], id);
      assert.equal(look(after, storage, day(2027, 12, 24))[0], id === "fengsui-jiye" ? HOLLY : SNOW);
    }
  });

  it("comes back when picked again, on loan: the saved theme stays the person's own", () => {
    const storage = memory();
    const prefs = fixed("fengsui-jiye");
    saveSeasonChoice(storage, season(storage, eve), "off");
    assert.deepEqual(pickTheme(prefs, "day", HOLLY, seasonView(storage, eve)), { changes: {}, season: null });
    // The light one over a dark theme is shown as picked
    assert.deepEqual(pickTheme(prefs, "day", SNOW, seasonView(storage, eve)), { changes: {}, season: SNOW });
    saveSeasonChoice(storage, season(storage, eve), SNOW);
    assert.equal(look(prefs, storage, eve)[0], SNOW);
    assert.equal(shownTheme(prefs, "day", seasonView(storage, eve)), SNOW);
    assert.equal(look(prefs, storage, day(2027, 1, 2))[0], "fengsui-jiye");
    saveSeasonChoice(storage, season(storage, eve), null);
    assert.equal(look(prefs, storage, eve)[0], HOLLY);
  });

  it("can be saved as the person's own theme once found, and then stays all year", () => {
    const storage = memory(KEPT);
    const picked = pickTheme(fixed("fengsui-sakura"), "day", HOLLY, seasonView(storage, eve));
    assert.deepEqual(picked, { changes: { theme: HOLLY }, season: null });
    const summer = seasonView(storage, day(2027, 7, 1));
    assert.deepEqual(pickTheme(fixed("fengsui-sakura"), "day", HOLLY, summer), { changes: { theme: HOLLY } });
    assert.equal(look(settlePreferences(fixed(HOLLY, { accent: "sky" }), summer), storage, day(2027, 7, 1)).join(), `${HOLLY},dark,sky`);
  });

  it("leaves a look alone that is this festival's already, unless the year brings a new design", () => {
    const storage = memory({ ...KEPT, ...ALL_FOUND });
    const next = day(2027, 12, 24);
    // 2027 has no design of its own: Fireside, Gingerbread and a kept Holly stay as the person wears them
    assert.deepEqual(look(fixed(FIRESIDE, { accent: "sky" }), storage, next), [FIRESIDE, "dark", "sky"]);
    assert.equal(look(fixed(GINGERBREAD), storage, next)[0], GINGERBREAD);
    assert.deepEqual(look(fixed(HOLLY, { accent: "sky" }), storage, next), [HOLLY, "dark", "sky"]);
    // In the edition's own year too: its bonus theme is not swapped for its main pair
    assert.equal(look(fixed(FIRESIDE), storage, eve)[0], FIRESIDE);
    // Following the system, each side by itself: the festival's own one stays, the other takes the season's
    const mixed: Preferences = { ...DEFAULT_PREFERENCES, followSystem: true, dayTheme: GINGERBREAD, nightTheme: "fengsui-jiye" };
    assert.deepEqual([false, true].map((dark) => look(mixed, storage, next, dark)[0]), [GINGERBREAD, HOLLY]);
    // A year with a design of its own shows it, over a festive look too; a year that draws from the old ones does not
    const over = (date: Date): string[] => {
      const { theme, accent } = seasonalAppearance(fixed(FIRESIDE, { accent: "sky" }), false, seasonView(memory({ ...KEPT, ...ALL_FOUND }), date, YEARS));
      return [theme, accent];
    };
    assert.deepEqual(over(day(2028, 12, 24)), [HOLLY, "default"], "2028 has a new design");
    assert.deepEqual(over(day(2029, 1, 1)), [HOLLY, "default"], "to the last day of its season");
    assert.deepEqual(over(day(2027, 12, 24)), [FIRESIDE, "sky"]);
    assert.deepEqual(over(day(2029, 12, 24)), [FIRESIDE, "sky"], "whichever earlier design 2029 draws");
    // Another festival's season goes over it like over every other theme
    const other = seasonalAppearance(fixed(FIRESIDE, { accent: "sky" }), false, seasonView(memory({ ...KEPT, ...ALL_FOUND }), day(2026, 2, 12), TWO));
    assert.deepEqual([other.theme, other.accent], [HOLLY, "default"]);
    // One of the season's pair picked for the season still shows
    saveSeasonChoice(storage, season(storage, next), SNOW);
    assert.equal(look(fixed(FIRESIDE), storage, next)[0], SNOW);
  });

  it("replaces a saved seasonal theme that is no longer offered by the default of its side", () => {
    const over = seasonView(memory(), day(2027, 1, 2));
    const saved = { "fengsui.theme": HOLLY, "fengsui.dayTheme": SNOW, "fengsui.nightTheme": "fengsui-sumi" };
    const { theme, dayTheme, nightTheme } = settlePreferences(loadPreferences(memory(saved)), over);
    assert.deepEqual([theme, dayTheme, nightTheme], [DEFAULT_PREFERENCES.nightTheme, DEFAULT_PREFERENCES.dayTheme, "fengsui-sumi"]);
  });

  it("never shows to automation: a bare `off` holds in every season (scripts/cdp.ts sets it in each tab)", () => {
    const storage = memory({ [SEASON_KEYS.choice]: "off" });
    for (const date of [eve, day(2027, 1, 1), day(2031, 12, 25)]) assert.deepEqual(look(fixed("fengsui-jiye", { accent: "sky" }), storage, date), ["fengsui-jiye", "dark", "sky"]);
    assert.ok(fs.readFileSync("scripts/cdp.ts", "utf8").includes(`localStorage.setItem("${SEASON_KEYS.choice}", "off")`));
  });

  it("is announced once a season", () => {
    const storage = memory();
    assert.deepEqual([1, 2].map(() => noticeSeason(storage, season(storage, eve))), [true, false]);
    assert.equal(noticeSeason(storage, season(storage, day(2027, 1, 1))), false);
    assert.equal(noticeSeason(storage, season(storage, day(2027, 12, 24))), true);
  });
});

describe("web core: finding the egg", () => {
  it("keeps an edition once, next to those kept before", () => {
    const storage = memory({ [SEASON_KEYS.unlocked]: "other-2025" });
    assert.deepEqual([unlockEdition(storage, "christmas-2026"), unlockEdition(storage, "christmas-2026")], [true, false]);
    assert.equal(storage.getItem(SEASON_KEYS.unlocked), "other-2025,christmas-2026");
  });

  it("does not claim to have kept it where the browser cannot remember", () => {
    const blocked = (): never => {
      throw new Error("blocked");
    };
    const storage = { getItem: blocked, setItem: blocked, removeItem: blocked };
    assert.equal(unlockEdition(storage, "christmas-2026"), false);
    assert.equal(unlockEdition({ ...memory(), temporary: true }, "christmas-2026"), false);
    assert.equal(saveSeasonChoice(storage, season(memory(), day(2026, 12, 25)), "off"), false);
    assert.deepEqual(look(DEFAULT_PREFERENCES, storage, day(2026, 12, 25)), [SNOW, "light", "default"]);
  });
});

describe("web core: finding every egg", () => {
  const eve = day(2026, 12, 24);
  const [xmas] = EDITIONS;
  const offered = (storage: KeyValueStorage, date: Date) => [GINGERBREAD, FIRESIDE].map((id) => themeOffered(id as Preferences["theme"], seasonView(storage, date)));

  it("counts each egg once, in either order, and says how many are left", () => {
    for (const [first, second] of [["snow", "sleigh"], ["sleigh", "snow"]] as const) {
      const storage = memory();
      assert.deepEqual(findEgg(storage, xmas, first), { fresh: true, left: 1 });
      assert.deepEqual(findEgg(storage, xmas, first), { fresh: false, left: 1 });
      assert.deepEqual(seasonView(storage, eve).complete, []);
      assert.deepEqual(findEgg(storage, xmas, second), { fresh: true, left: 0 });
      assert.deepEqual(findEgg(storage, xmas, second), { fresh: false, left: 0 });
      assert.deepEqual(seasonView(storage, eve).complete, ["christmas-2026"]);
    }
  });

  it("keeps the count of each edition apart, and claims nothing where the browser cannot remember", () => {
    const calendar: Calendar = { festivals: [MOVING, christmas], editions: [xmas, { ...edition("moving", 2026), eggs: ["snow"], bonus: { light: SNOW, dark: HOLLY } }] };
    const storage = memory();
    assert.deepEqual(findEgg(storage, calendar.editions[1]!, "snow"), { fresh: true, left: 0 });
    assert.deepEqual(seasonView(storage, eve, calendar).complete, ["moving-2026"]);
    assert.deepEqual(findEgg(storage, xmas, "snow"), { fresh: true, left: 1 });
    assert.equal(findEgg({ ...memory(), temporary: true }, xmas, "snow"), null);
  });

  it("lists the bonus pair only then, in and out of season, never marked as limited", () => {
    for (const date of [eve, day(2027, 7, 1), day(2027, 12, 25)]) {
      for (const seed of [{}, KEPT, { ...KEPT, [SEASON_KEYS.found]: "christmas-2026:snow" }]) assert.deepEqual(offered(memory(seed), date), [false, false]);
      assert.deepEqual(offered(memory(ALL_FOUND), date), [true, true]);
      for (const id of [GINGERBREAD, FIRESIDE] as const) assert.equal(themeLimited(id, seasonView(memory(ALL_FOUND), date)), false);
    }
  });

  it("never puts it on by itself, and picks it like an ordinary theme during the season", () => {
    const storage = memory({ ...KEPT, ...ALL_FOUND });
    assert.deepEqual([false, true].map((dark) => look(DEFAULT_PREFERENCES, storage, eve, dark)[0]), [SNOW, HOLLY]);
    const prefs = fixed("fengsui-jiye");
    const picked = pickTheme(prefs, "day", FIRESIDE, seasonView(storage, eve));
    assert.deepEqual(picked, { changes: { theme: FIRESIDE }, season: "off" });
    saveSeasonChoice(storage, season(storage, eve), "off");
    for (const date of [eve, day(2027, 7, 1)]) assert.equal(look({ ...prefs, ...picked.changes }, storage, date)[0], FIRESIDE);
  });

  it("replaces a saved bonus theme that is not offered by the default of its side, and keeps an offered one", () => {
    const saved = { "fengsui.theme": FIRESIDE, "fengsui.dayTheme": GINGERBREAD, "fengsui.nightTheme": FIRESIDE };
    const settled = (seed: Record<string, string>) => {
      const { theme, dayTheme, nightTheme } = settlePreferences(loadPreferences(memory(saved)), seasonView(memory(seed), eve));
      return [theme, dayTheme, nightTheme];
    };
    assert.deepEqual(settled(KEPT), [DEFAULT_PREFERENCES.nightTheme, DEFAULT_PREFERENCES.dayTheme, DEFAULT_PREFERENCES.nightTheme]);
    assert.deepEqual(settled(ALL_FOUND), [FIRESIDE, GINGERBREAD, FIRESIDE]);
  });

  it("does not take a bonus theme for one of the main pair, which has the eggs and the decorations", () => {
    for (const id of [GINGERBREAD, FIRESIDE]) assert.deepEqual([editionOf(id), bonusOf(id)?.id], [undefined, "christmas-2026"]);
    for (const id of [HOLLY, SNOW]) assert.deepEqual([editionOf(id)?.id, bonusOf(id)], ["christmas-2026", undefined]);
    assert.equal(bonusOf(undefined), undefined);
  });

  it("is forgotten by the preview's reset, which clears every key of the season", () => {
    assert.equal(SEASON_KEYS.found, "fengsui.foundEggs");
    assert.match(fs.readFileSync("web/src/boot.ts", "utf8"), /preview === "reset"\) for \(const key of Object\.values\(SEASON_KEYS\)\) storage\.removeItem\(key\)/);
  });
});

describe("web core: falling snow", () => {
  it("is on until switched off, and never runs over the system's reduced motion", () => {
    const wanted = (stored: Record<string, string>) => loadPreferences(memory(stored)).festiveMotion;
    assert.equal(festiveMotionOn(wanted({}), false), true, "nothing stored");
    assert.equal(festiveMotionOn(wanted({ "fengsui.festiveMotion": "0" }), false), false, "switched off");
    assert.equal(festiveMotionOn(wanted({}), true), false, "reduced motion");
    assert.equal(festiveMotionOn(wanted({ "fengsui.festiveMotion": "1" }), true), false, "reduced motion wins");
  });
});

describe("the preview address", () => {
  it("works in the online demo only", () => {
    assert.equal(eggPreview("?eggs=fast", true), "fast");
    assert.equal(eggPreview("?router=zte&eggs=reset", true), "reset");
    for (const search of ["", "?eggs", "?eggs=slow"]) assert.equal(eggPreview(search, true), null);
    for (const search of ["?eggs=fast", "?eggs=reset"]) assert.equal(eggPreview(search, false), null);
    // The page the daemon serves never claims to be the demo
    assert.doesNotMatch(fs.readFileSync("web/index.html", "utf8"), /data-demo/);
  });

  it("puts today on the first day of the season", () => {
    const now = day(2026, 12, 23).getTime();
    assert.equal(festivalYear(christmas, seasonDay(now, null)), null);
    assert.equal(festivalYear(christmas, seasonDay(now, "fast")), 2026);
  });
});
