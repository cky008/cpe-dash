import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { Translator, detectLocale, interpolate, isLocale, pluralTemplate } from "../web/src/core/i18n.ts";
import { en } from "../web/src/i18n/en.ts";
import { zhCN } from "../web/src/i18n/zh-CN.ts";
import { ACCESS_TEXT } from "../web/src/i18n/access.ts";
import { ACCENT_NAMES, APPEARANCE_TEXT } from "../web/src/i18n/appearance.ts";
import { CELLULAR_TEXT } from "../web/src/i18n/cellular.ts";
import { MCP_GUIDE_TEXT } from "../web/src/i18n/mcp-guide.ts";
import { SETTINGS_TEXT } from "../web/src/i18n/settings.ts";

describe("web core: i18n", () => {
  it("interpolates linearly and leaves unknown placeholders visible", () => {
    assert.equal(interpolate("{a} + {b} = {c}", { a: 1, b: "2" }), "1 + 2 = {c}");
    assert.equal(interpolate("no params"), "no params");
    assert.equal(interpolate("open {never", { never: 1 }), "open {never");
    assert.equal(interpolate("{x}{x}", { x: "y" }), "yy");
    assert.equal(interpolate("{__proto__}", { a: 1 }), "{__proto__}");
  });

  it("detects the locale from a saved choice, then the browser languages", () => {
    assert.equal(detectLocale("en", ["zh-CN"]), "en");
    assert.equal(detectLocale(null, ["zh-TW", "en"]), "zh-CN");
    assert.equal(detectLocale("fr", ["en-GB"]), "en");
    assert.equal(detectLocale(null, ["de-DE"]), "en");
    assert.equal(isLocale("zh-CN"), true);
    assert.equal(isLocale("zh"), false);
  });

  it("translates, picks bilingual payload fields and notifies only on real changes", () => {
    const tr = new Translator<"hi">("zh-CN", { hi: "你好 {name}" });
    assert.equal(tr.t("hi", { name: "烽燧" }), "你好 烽燧");
    assert.equal(tr.pick("中文", "English"), "中文");
    assert.equal(tr.pick("", "English"), "English");
    const seen: string[] = [];
    const off = tr.onChange((l) => seen.push(l));
    assert.equal(tr.setLocale("zh-CN"), false);
    assert.equal(tr.setLocale("en"), false, "no English dictionary yet");
    assert.equal(tr.has("en"), false);
    tr.add("en", { hi: "Hi {name}" });
    assert.equal(tr.setLocale("en"), true);
    assert.equal(tr.t("hi", { name: "FengSui" }), "Hi FengSui");
    assert.equal(tr.pick("中文", ""), "中文");
    off();
    tr.setLocale("zh-CN");
    assert.deepEqual(seen, ["en"]);
    assert.equal(tr.locale, "zh-CN");
  });

  it("says one in the singular where the language has one", () => {
    const tr = new Translator<"cells" | "cells_one" | "plain" | "two">("en", { cells: "{count} cells", cells_one: "{count} cell", plain: "{count} rows", two: "{a} of {b}" });
    assert.equal(tr.t("cells", { count: 1 }), "1 cell");
    assert.deepEqual([0, 2, 1.5].map((count) => tr.t("cells", { count })), ["0 cells", "2 cells", "1.5 cells"]);
    assert.equal(tr.t("cells", { count: "1" }), "1 cells", "a number already written out is no count");
    assert.equal(tr.t("plain", { count: 1 }), "1 rows", "no singular entry: the plain one");
    assert.equal(pluralTemplate<"two" | "two_one">({ two: "{a} of {b}", two_one: "x" }, "en", "two", { a: 1, b: 1 }), "{a} of {b}", "two numbers: no one count to go by");
    tr.add("zh-CN", { cells: "{count} 个小区", cells_one: "单数", plain: "{count} 行", two: "{a}/{b}" });
    tr.setLocale("zh-CN");
    assert.equal(tr.t("cells", { count: 1 }), "1 个小区", "Chinese has no singular");
    assert.equal(pluralTemplate<"x">(undefined, "en", "x", { n: 1 }), undefined);
    tr.setLocale("en");
    assert.equal(tr.template<"rows" | "rows_one">({ rows: "{n} rows", rows_one: "{n} row" }, "rows", { n: 1 }), "{n} row", "a panel's own dictionary too");
  });
});

describe("web core: dictionaries", () => {
  it("defines the same non-empty keys in both languages with the same placeholders", () => {
    const zhKeys = Object.keys(zhCN).sort();
    assert.deepEqual(Object.keys(en).sort(), zhKeys);
    const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? "").sort();
    for (const key of zhKeys) {
      const zh = zhCN[key as keyof typeof zhCN];
      const english = en[key as keyof typeof zhCN];
      assert.ok(zh.trim() && english.trim(), `empty translation for ${key}`);
      assert.deepEqual(placeholders(english), placeholders(zh), `placeholder mismatch in ${key}`);
    }
  });

  it("keeps the dictionaries free of markup (they are rendered as text nodes)", () => {
    for (const file of ["web/src/i18n/zh-CN.ts", "web/src/i18n/en.ts"]) {
      assert.doesNotMatch(fs.readFileSync(file, "utf8"), /<\/?[a-z][a-z0-9]*[\s>]/i, file);
    }
  });

  it("names no one router model or address in text that every router shows", () => {
    // Only text shown on the Huawei H168-383 path may name it (its band list, its own firmware switch)
    const huaweiOnly = new Set(["nb.unsupported", "cl.band_hint", "ctl.ddos_note"]);
    for (const dict of [zhCN, en]) {
      for (const [key, text] of Object.entries(dict)) {
        if (huaweiOnly.has(key)) continue;
        assert.doesNotMatch(text, /H168-383|192\.168\.8\.1|Huawei|华为/, key);
      }
    }
  });

  it("has a singular for every English sentence that counts something", () => {
    const dicts: Record<string, Readonly<Record<string, string>>> = { main: en, settings: SETTINGS_TEXT.en, cellular: CELLULAR_TEXT.en, access: ACCESS_TEXT.en };
    // A count that is never 1 (lock rollback and the check after a lock on an unverified router take 3 minutes or more, the delete limit is fixed), one with its own wording for 1, a unit written short
    const exempt = new Set([
      "main: heal.note_on", "main: heal.note_guard", "main: chat.delete_thread_too_long", "settings: lifetime_days", "settings: pause_active",
      // These windows use the same three-minute lower bound as heal.note_guard, also with ordinary rollback off.
      "settings: agent_prompt_rollback_window", "settings: exp_scope_bandLock", "settings: exp_scope_cellLock",
    ]);
    const missing: string[] = [];
    for (const [name, dict] of Object.entries(dicts)) {
      for (const [key, text] of Object.entries(dict)) {
        // `unlink_one` unlinks one chat: it is no singular
        if (key.endsWith("_one") && key !== "unlink_one") {
          const base = dict[key.slice(0, -"_one".length)];
          assert.ok(base !== undefined, `${name}: ${key} has no plain form`);
          continue;
        }
        if (/\{\w+\} (?:more )?(?:attempts|cells|layers|messages|devices|minutes|days)\b/.test(text) && !(`${key}_one` in dict) && !exempt.has(`${name}: ${key}`)) missing.push(`${name}: ${key}`);
      }
    }
    assert.deepEqual(missing, []);
  });

  it("calls each thing by one Chinese name", () => {
    const dicts: Record<string, Readonly<Record<string, string>>> = { main: zhCN, settings: SETTINGS_TEXT["zh-CN"], cellular: CELLULAR_TEXT["zh-CN"], access: ACCESS_TEXT["zh-CN"] };
    // An SMS is 短信 (信息 stays the alert level and plain "information"), a cell is 小区, the device is the
    // router, the first page is 总览 (控制台 is the whole console), and a lock is 锁频段 / 锁小区
    const sms = (entry: string): boolean => /^main: (sms|chat|new|contacts|trash)\./.test(entry);
    const rules: ReadonlyArray<[RegExp, (entry: string) => boolean]> = [
      [/信息/, sms],
      [/基站/, () => true],
      // err.upstream: the daemon's other work changes the line next to it, so it follows with that
      [/CPE(?!_)/, (entry) => entry !== "main: err.upstream"],
      [/^控制台$/, () => true],
      [/频段锁定|锁定频段|小区锁定|锁定小区|频点锁定/, () => true],
    ];
    const wrong: string[] = [];
    for (const [name, dict] of Object.entries(dicts)) {
      for (const [key, text] of Object.entries(dict)) {
        for (const [pattern, applies] of rules) if (pattern.test(text) && applies(`${name}: ${key}`)) wrong.push(`${name}: ${key}: ${text.slice(0, 40)}`);
      }
    }
    assert.deepEqual(wrong, []);
  });

  it("quotes a button or a label in the words it shows, with curly quotes in English", () => {
    const zh = [zhCN, SETTINGS_TEXT["zh-CN"], CELLULAR_TEXT["zh-CN"], ACCESS_TEXT["zh-CN"], APPEARANCE_TEXT["zh-CN"], ACCENT_NAMES["zh-CN"], MCP_GUIDE_TEXT["zh-CN"]];
    const english = [en, SETTINGS_TEXT.en, CELLULAR_TEXT.en, ACCESS_TEXT.en, APPEARANCE_TEXT.en, ACCENT_NAMES.en, MCP_GUIDE_TEXT.en];
    // Quoted on purpose though no label says it: a mode FengSui does not offer, a setting named in a sentence,
    // a menu of the router's own page, and the headings of the report an agent writes or an issue asks for
    const named = new Set(["仅 5G", "设备上网", "开机要 PIN", "支持的设备", "路由器网页里的选项", "安全 → MAC 地址过滤", "其他发现", "能用的功能", "不能用或有问题的", "Options on the router's page", "Other findings", "What works", "What does not work"]);
    const misquoted = (dicts: ReadonlyArray<Readonly<Record<string, string>>>, quote: RegExp): string[] => {
      const shown = new Set(dicts.flatMap((dict) => Object.values(dict)).map((text) => text.trim()));
      return dicts.flatMap((dict) =>
        Object.entries(dict).flatMap(([key, text]) =>
          [...text.matchAll(quote)]
            .map((m) => m[1] ?? "")
            // A placeholder fills itself in; a path is right when each of its steps is a label
            .filter((quoted) => !quoted.includes("{") && !named.has(quoted) && !quoted.split(/\s*→\s*/).every((step) => shown.has(step)))
            .map((quoted) => `${key}: ${quoted}`)
        )
      );
    };
    assert.deepEqual(misquoted(zh, /「([^」]+)」/g), []);
    assert.deepEqual(misquoted(english, /“([^”]+)”/g), []);
    assert.deepEqual(english.flatMap((dict) => Object.entries(dict).filter(([, text]) => text.includes('"')).map(([key]) => key)), [], "straight quotes");
  });

  it("keeps no entry the code never shows, in the console's dictionaries or the daemon's", () => {
    const sources = (dir: string): string[] =>
      fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).map((f) => path.join(dir, f));
    const code = [...sources("web/src"), ...sources("src"), ...sources("scripts")]
      .filter((file) => !file.startsWith(path.join("web", "src", "i18n")))
      .map((file) => fs.readFileSync(file, "utf8"))
      .concat(fs.readFileSync("web/index.html", "utf8"))
      .join("\n");
    // A key built at run time (`fail_${reason}`, `alerts.${severity}`) counts by the prefix it is built from
    const built = [...code.matchAll(/[`"']([A-Za-z0-9_.]{2,}[._])\$\{/g)].map((m) => m[1] ?? "");
    const quoted = (key: string): boolean => code.includes(`"${key}"`) || code.includes(`'${key}'`) || code.includes(`\`${key}\``) || built.some((prefix) => key.startsWith(prefix));
    // The singular of a sentence about a count is found through its plain key (`tn`)
    const named = (key: string): boolean => quoted(key) || (key.endsWith("_one") && quoted(key.slice(0, -"_one".length)));
    const consoleKeys = fs
      .readdirSync("web/src/i18n")
      .flatMap((file) => [...fs.readFileSync(path.join("web/src/i18n", file), "utf8").matchAll(/^ {2}"?([A-Za-z0-9_.]+)"?: [`"']/gm)].map((m) => `${file}: ${m[1] ?? ""}`));
    const flat = (node: unknown, prefix = ""): string[] =>
      typeof node === "object" && node !== null ? Object.entries(node).flatMap(([key, value]) => flat(value, `${prefix}${key}.`)) : [prefix.slice(0, -1)];
    const daemonKeys = flat(JSON.parse(fs.readFileSync("locales/en.json", "utf8"))).map((key) => `locales/en.json: ${key}`);
    assert.ok(consoleKeys.length > 1000 && daemonKeys.length > 100, "the dictionaries were read");
    assert.deepEqual([...consoleKeys, ...daemonKeys].filter((entry) => !named(entry.slice(entry.indexOf(": ") + 2))), []);
  });
});
