import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { detectLocale } from "../web/src/core/i18n.ts";
import { APPEARANCE_TEXT } from "../web/src/i18n/appearance.ts";

describe("web i18n: choosing and switching the language", () => {
  it("reads every Chinese browser language as simplified Chinese, and says so where the language is chosen", () => {
    for (const lang of ["zh", "zh-CN", "zh-TW", "zh-HK", "zh-Hant"]) assert.equal(detectLocale(null, [lang]), "zh-CN", lang);
    assert.match(fs.readFileSync("web/src/core/i18n.ts", "utf8"), /zh-TW and zh-HK read the simplified dictionary on purpose/);
    assert.deepEqual([APPEARANCE_TEXT["zh-CN"].language, APPEARANCE_TEXT.en.language], ["语言 / Language", "Language / 语言"]);
  });

  it("says so when the other language cannot be loaded, rather than doing nothing", () => {
    const source = fs.readFileSync("web/src/ui/appearance.ts", "utf8");
    const calls = [...source.matchAll(/switchLocale\(locale\)[^;]*;/g)].map((m) => m[0]);
    assert.ok(calls.length >= 1);
    for (const call of calls) assert.match(call, /\.catch\(\(\) => ctx\.toast\(ctx\.t\("err\.network"\), "error"\)\)/, call);
    assert.doesNotMatch(source, /void switchLocale\(/);
  });
});
