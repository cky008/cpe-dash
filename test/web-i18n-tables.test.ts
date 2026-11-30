import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { en } from "../web/src/i18n/en.ts";
import { zhCN } from "../web/src/i18n/zh-CN.ts";

type Table = Readonly<Record<string, string>>;

/** Every table of words in `web/src/i18n`: the main dictionary and each export that holds one table per language. */
async function tables(): Promise<Array<[string, Table, Table]>> {
  const found: Array<[string, Table, Table]> = [["main", zhCN, en]];
  const dir = path.join("web", "src", "i18n");
  for (const file of fs.readdirSync(dir).filter((name) => !["en.ts", "zh-CN.ts"].includes(name))) {
    const module = (await import(`../${dir}/${file}`)) as Record<string, unknown>;
    for (const [name, value] of Object.entries(module)) {
      if (!value || typeof value !== "object") continue;
      const { "zh-CN": zh, en: english } = value as Record<string, unknown>;
      if (zh && english && typeof zh === "object" && typeof english === "object") found.push([`${file} ${name}`, zh as Table, english as Table]);
    }
  }
  return found;
}

const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? "").sort();

describe("web i18n: every table of words", () => {
  it("finds the split tables, not only the main dictionary", async () => {
    const names = (await tables()).map(([name]) => name);
    for (const name of ["settings.ts SETTINGS_TEXT", "cellular.ts CELLULAR_TEXT", "access.ts ACCESS_TEXT", "access.ts ACCESS_ERRORS", "appearance.ts APPEARANCE_TEXT", "appearance.ts THEME_NAMES", "appearance.ts ACCENT_NAMES", "mcp-guide.ts MCP_GUIDE_TEXT", "help.ts HELP_TEXT"]) {
      assert.ok(names.includes(name), `${name} in ${names.join(", ")}`);
    }
  });

  it("has the same non-empty keys in both languages, with the same placeholders and no HTML", async () => {
    for (const [name, zh, english] of await tables()) {
      assert.deepEqual(Object.keys(english).sort(), Object.keys(zh).sort(), name);
      for (const key of Object.keys(zh)) {
        const [a, b] = [zh[key] ?? "", english[key] ?? ""];
        assert.ok(typeof a === "string" && typeof b === "string" && a.trim() && b.trim(), `${name} ${key}`);
        assert.deepEqual(placeholders(b), placeholders(a), `${name} ${key}`);
        assert.doesNotMatch(a + b, /<\/?[a-z][a-z0-9]*[\s>]/i, `${name} ${key}`);
      }
    }
  });

  it("calls the router the router in Chinese, not CPE", async () => {
    // err.upstream follows once the daemon's own wording of it lands
    for (const [name, zh] of await tables()) {
      for (const [key, text] of Object.entries(zh)) if (!(name === "main" && key === "err.upstream")) assert.doesNotMatch(text, /\bCPE\b/, `${name} ${key}: ${text}`);
    }
  });
});
