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

describe("console stylesheet: individual transforms", () => {
  /** The declarations of the first rule whose selector is exactly `selector`. */
  const rule = (selector: string): string => {
    const start = NORMAL.indexOf(`  ${selector} {`);
    assert.ok(start >= 0, `web/styles.css has no rule for ${selector}`);
    return NORMAL.slice(start, NORMAL.indexOf("}", start));
  };
  // The high-contrast overrides repeat selectors whose own rules are the ones checked here
  const NORMAL = CSS.replace(block(/@media \(forced-colors: active\)/), "");

  it("lifts and presses with translate and scale, so pressing a hovered button keeps its lift", () => {
    assert.match(rule(".fab-compose"), /translate: 0;\s*scale: 1;/, "an identity transform on the base: no new stacking context on hover");
    assert.match(rule(".fab-compose:hover"), /translate: 0 -2px;\s*scale: 1\.06;/);
    assert.match(rule(".fab-compose:active"), /scale: 0\.92;/);
    assert.doesNotMatch(rule(".fab-compose:active"), /translate|transform/, "the hover's lift stays while pressed");
    for (const [base, state] of [
      [".swatch", ".swatch:hover"],
      [".thread-row", ".thread-row:active"],
      [".otp-chip", ".otp-chip:active"],
    ] as const) {
      assert.match(rule(base), /scale: 1;/, `${base} starts from an identity scale`);
      assert.match(rule(state), /scale: [\d.]+;/);
      assert.doesNotMatch(rule(state), /transform:/);
    }
    assert.match(rule(".theme-card .preview"), /translate: 0;/);
    assert.match(rule(".theme-card:hover .preview"), /translate: 0 -2px;/);
  });

  it("transitions only what changes", () => {
    assert.doesNotMatch(rule(".nav-item"), /transform/, "nothing ever moves a nav item");
  });
});

describe("console stylesheet: text wrapping", () => {
  it("balances short headings and keeps paragraphs free of a lone last word", () => {
    assert.match(CSS, /:where\(dialog h2, dialog h3, main h2, main h3\) \{\s*text-wrap: balance;\s*\}/);
    assert.match(CSS, /:where\(\.fs-notice, \.fs-banner, dialog p, \.bubble\) \{\s*text-wrap: pretty;\s*\}/);
  });

  it("never balances everything, which would cost layout on every element", () => {
    assert.doesNotMatch(CSS, /(^|\n)\s*(\*|html|body)\s*\{[^}]*text-wrap: balance/);
  });
});

describe("console text sizes", () => {
  it("sizes text in rem, so the browser's font size setting scales it", () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(file);
        else if (file.endsWith(".ts")) {
          for (const match of fs.readFileSync(file, "utf8").matchAll(/text-\[[\d.]+px\]/g)) offenders.push(`${file}: ${match[0]}`);
        }
      }
    };
    walk("web/src");
    assert.deepEqual(offenders, []);
    assert.match(fs.readFileSync("web/src/ui/sms/compose.ts", "utf8"), /text-\[0\.9375rem\]/, "the SMS composer matches the bubbles' 0.9375rem");
  });
});

describe("console browser floor", () => {
  it("builds for Safari 16.4, the oldest Safari whose CSS the console's Tailwind output works in, and says so", () => {
    assert.match(fs.readFileSync("scripts/build-web.ts", "utf8"), /target: \["es2022", "safari16\.4"\]/);
    assert.match(fs.readFileSync("docs/guide/en/dashboard.md", "utf8"), /Safari 16\.4/);
    assert.match(fs.readFileSync("docs/guide/zh/dashboard.md", "utf8"), /Safari 16\.4/);
  });
});
