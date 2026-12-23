import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { en } from "../web/src/i18n/en.ts";
import { zhCN } from "../web/src/i18n/zh-CN.ts";

const ENV_NAME = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b|\.env\b/;

describe("web: developer details stay out of the way", () => {
  it("says where to turn self-healing on without naming .env variables", () => {
    // The settings page's "follows .env" is the one place those names belong
    for (const text of [zhCN["heal.hint"], en["heal.hint"]]) {
      assert.doesNotMatch(text, ENV_NAME);
      assert.match(text, /烽燧设置 → 常规|FengSui settings → General/);
    }
  });

  it("shows how many bands are picked and keeps the hex mask in the tooltip", () => {
    assert.equal(zhCN["ctl.band_count"], "已选 {count} 个");
    assert.equal(en["ctl.band_count"], "{count} selected");
    const source = fs.readFileSync("web/src/ui/controls.ts", "utf8");
    assert.match(source, /el\.textContent = [^;]*ctx\.t\("ctl\.band_count"/);
    assert.match(source, /el\.title = ctx\.t\("ctl\.mask"/);
    assert.doesNotMatch(source, /textContent = [^;]*"ctl\.mask"/, "the mask is not in the text a person reads");
  });
});
