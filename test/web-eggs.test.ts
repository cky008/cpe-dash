import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { CLICK_GAP_MS, ClickRun, FAST_IDLE_MS, IDLE_MS, IdleWatch, KEY_GAP_MS, SLEIGH_SLACK_PX, SNOW_CLICKS, TypedWord, isHatDay, isSleighWord, onSleigh } from "../web/src/core/eggs.ts";
import { EDITIONS } from "../web/src/core/seasonal.ts";

const type = (word: TypedWord, keys: Iterable<string>, start = 0, step = 100): boolean[] => [...keys].map((key, i) => word.key(key, start + i * step));

describe("web core: easter eggs", () => {
  it("let it snow on the fifth quick click, and again after five more", () => {
    const run = new ClickRun();
    const clicks = Array.from({ length: SNOW_CLICKS * 2 }, (_, i) => run.click(i * 200));
    assert.deepEqual(clicks.flatMap((hit, i) => (hit ? [i + 1] : [])), [5, 10]);
  });

  it("start counting again after a pause between clicks", () => {
    const run = new ClickRun();
    for (let i = 0; i < 4; i++) assert.equal(run.click(i * CLICK_GAP_MS), false);
    const late = 4 * CLICK_GAP_MS + 1;
    assert.equal(run.click(late), false);
    for (let i = 1; i < 4; i++) assert.equal(run.click(late + i), false);
    assert.equal(run.click(late + 4), true);
  });

  it("hear hohoho in either case, after other letters, once per word", () => {
    assert.deepEqual(type(new TypedWord(), "hohoho"), [false, false, false, false, false, true]);
    assert.equal(type(new TypedWord(), "xxHoHohO").at(-1), true);
    assert.equal(type(new TypedWord(), "hohohoho").filter(Boolean).length, 1);
    assert.equal(type(new TypedWord(), "hohohohohoho").filter(Boolean).length, 2);
  });

  it("do not hear it across another key or a long pause", () => {
    assert.equal(type(new TypedWord(), "hohxoho").includes(true), false);
    assert.equal(type(new TypedWord(), ["h", "o", "h", "Enter", "o", "h", "o"]).includes(true), false);
    assert.equal(type(new TypedWord(), "hohoho", 0, KEY_GAP_MS + 1).includes(true), false);
  });

  it("wake the sleigh that waits in the footer with a click on it, a fingertip's width around it included, and never a hidden one", () => {
    const box = { left: 800, top: 40, right: 892, bottom: 65 };
    assert.deepEqual([[846, 52], [800, 40], [892, 65], [800 - SLEIGH_SLACK_PX, 40 - SLEIGH_SLACK_PX], [892 + SLEIGH_SLACK_PX, 65 + SLEIGH_SLACK_PX]].map(([x, y]) => onSleigh(x!, y!, box)), [true, true, true, true, true]);
    assert.deepEqual([[800 - SLEIGH_SLACK_PX - 1, 52], [892 + SLEIGH_SLACK_PX + 1, 52], [846, 40 - SLEIGH_SLACK_PX - 1], [846, 65 + SLEIGH_SLACK_PX + 1], [100, 52]].map(([x, y]) => onSleigh(x!, y!, box)), [false, false, false, false, false]);
    // The other theme's sleigh is not drawn: its box is empty, and a click at the page's corner is not on it
    assert.equal(onSleigh(0, 0, { left: 0, top: 0, right: 0, bottom: 0 }), false);
  });

  it("takes the word from a search box too, where a phone has its keys: the whole of it and nothing else", () => {
    assert.deepEqual(["hohoho", " HoHoHo ", "HOHOHO"].map(isSleighWord), [true, true, true]);
    assert.deepEqual(["", "hoho", "hohohoho", "say hohoho", "ho ho ho"].map(isSleighWord), [false, false, false, false, false]);
  });

  it("call the page idle only after the whole wait since the last touch", () => {
    const watch = new IdleWatch(IDLE_MS, 1000);
    assert.equal(watch.idle(1000 + IDLE_MS - 1), false);
    assert.equal(watch.idle(1000 + IDLE_MS), true);
    watch.touch(5000 + IDLE_MS);
    assert.equal(watch.idle(6000 + IDLE_MS), false);
  });

  it("ignore a pointer event that repeats where the pointer already was", () => {
    const watch = new IdleWatch(1000, 0);
    assert.equal(watch.move(10, 20, 500), true);
    assert.equal(watch.move(10, 20, 1400), false);
    assert.equal(watch.idle(1500), true);
    assert.equal(watch.move(11, 20, 1600), true);
    assert.equal(watch.idle(1700), false);
  });

  it("put the hat on for 24 and 25 December in local time", () => {
    assert.deepEqual([23, 24, 25, 26].map((day) => isHatDay(new Date(2026, 11, day, 12))), [false, true, true, false]);
    assert.equal(isHatDay(new Date(2026, 11, 24, 0, 0)), true);
    assert.equal(isHatDay(new Date(2026, 11, 25, 23, 59)), true);
    assert.equal(isHatDay(new Date(2026, 10, 24)), false);
  });

  it("hurry in a preview", () => {
    assert.ok(FAST_IDLE_MS < IDLE_MS);
  });

  it("report every egg the edition lists", () => {
    const source = fs.readFileSync("web/src/ui/eggs-christmas-2026.ts", "utf8");
    assert.deepEqual([...source.matchAll(/\bfound\("(\w+)"/g)].map(([, id]) => id).sort(), [...EDITIONS[0].eggs].sort());
  });

  it("send and store nothing themselves", () => {
    for (const file of ["web/src/core/eggs.ts", "web/src/ui/eggs-christmas-2026.ts", "web/src/ui/decor-christmas-2026.ts", "web/src/ui/decor-christmas-2026-cards.ts", "web/src/ui/decor-christmas-2026-gingerbread.ts"]) {
      assert.doesNotMatch(fs.readFileSync(file, "utf8"), /\bfetch\(|ctx\.api|ctx\.storage|localStorage|sessionStorage|XMLHttpRequest|sendBeacon/, file);
    }
  });
});

describe("the decorations", () => {
  it("leave the page's own mark alone and take no click", () => {
    const html = fs.readFileSync("web/index.html", "utf8");
    assert.doesNotMatch(html, /xmas|christmas/i, "nothing of an edition is in the page itself");
    const decor = fs.readFileSync("web/src/ui/decor-christmas-2026.ts", "utf8");
    assert.match(decor, /#i-mark \.fs-mark-main"\)\?\.getAttribute\("d"\)/, "the stripes are clipped by the mark's own path, not by a copy");
    assert.match(decor, /\.xmas\{pointer-events:none/);
  });
});
