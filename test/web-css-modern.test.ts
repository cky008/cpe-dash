import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";

/** Rules from the Chrome modern web guidance audit, read off the console's stylesheet source. */
const CSS = fs.readFileSync("web/styles.css", "utf8");

/** The text of the block that opens at the first match of `opener`, braces balanced. */
function block(opener: RegExp): string {
  const match = opener.exec(CSS);
  assert.ok(match, `web/styles.css has no ${opener}`);
  const open = CSS.indexOf("{", match.index);
  let depth = 0;
  for (let i = open; i < CSS.length; i += 1) {
    if (CSS[i] === "{") depth += 1;
    else if (CSS[i] === "}" && --depth === 0) return CSS.slice(match.index, i + 1);
  }
  return CSS.slice(match.index);
}

describe("console stylesheet: scrollbars", () => {
  it("colours scrollbars with its own token, not daisyUI's oklch mix, and keeps the WebKit rules for browsers without scrollbar-color", () => {
    const include = block(/@plugin "daisyui"/);
    assert.doesNotMatch(include, /\bscrollbar\b/, "daisyUI's scrollbar part mixes in oklch and its thumb is under 3:1");
    assert.match(CSS, /:root \{[^}]*scrollbar-color: var\(--scrollbar-thumb\) var\(--scrollbar-track\);/);
    assert.match(CSS, /--scrollbar-thumb: color-mix\(in oklab, var\(--color-base-content\) 50%, transparent\)/);
    assert.match(block(/@media \(prefers-contrast: more\) \{\s*:root \{\s*--scrollbar-thumb/), /--scrollbar-thumb: var\(--color-base-content\)/);
    // scrollbar-color switches the legacy pseudo-elements off, so they live only where it is unsupported
    const legacy = block(/@supports not \(scrollbar-color: auto\)/);
    assert.match(legacy, /::-webkit-scrollbar \{/);
    assert.equal(CSS.split("::-webkit-scrollbar {").length - 1, 1, "no WebKit scrollbar rule outside the @supports block");
  });
});

describe("console dialogs: viewport units", () => {
  it("caps dialog heights with the dynamic viewport, so a phone's toolbar never hides a dialog's buttons", () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(file);
        else if (file.endsWith(".ts") && /max-h-\[\d+vh\]/.test(fs.readFileSync(file, "utf8"))) offenders.push(file);
      }
    };
    walk("web/src/ui");
    assert.deepEqual(offenders, []);
    assert.match(fs.readFileSync("web/src/ui/settings.ts", "utf8"), /max-h-\[90dvh\]/);
  });
});
