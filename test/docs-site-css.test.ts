import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";

/** Rules from the Chrome modern web guidance audit, read off the documentation site's stylesheet. */
const CSS = fs.readFileSync("docs/site/site.css", "utf8");

/** The custom properties of the first block that opens with `opener`. */
function palette(opener: string): Record<string, string> {
  const start = CSS.indexOf(`${opener} {`);
  assert.ok(start >= 0, `docs/site/site.css has no ${opener}`);
  const body = CSS.slice(start, CSS.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6});/g)].map((m) => [m[1] ?? "", m[2] ?? ""]));
}

/** WCAG 2 contrast ratio of two #rrggbb colours. */
function contrast(a: string, b: string): number {
  const luminance = (hex: string): number => {
    const [r = 0, g = 0, bl = 0] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

describe("documentation site stylesheet: contrast", () => {
  it("draws small text and callout titles at 4.5:1 or better on the page and the soft panels", () => {
    for (const opener of [":root", ":root[data-theme=\"dark\"]"]) {
      const colours = palette(opener);
      for (const text of ["--muted", "--faint", "--tip", "--warning"]) {
        for (const ground of ["--bg", "--bg-soft"]) {
          const ratio = contrast(colours[text] ?? "", colours[ground] ?? "");
          assert.ok(ratio >= 4.5, `${opener} ${text} on ${ground}: ${ratio.toFixed(2)}:1`);
        }
      }
    }
  });
});

/** The declarations of the first top-level rule whose selector list holds exactly `selector`. */
function rule(selector: string): string {
  for (const match of CSS.matchAll(/(?:^|\n)([^{}@/]+)\{([^{}]*)\}/g)) {
    if ((match[1] ?? "").split(",").some((part) => part.trim() === selector)) return match[2] ?? "";
  }
  assert.fail(`docs/site/site.css has no rule for ${selector}`);
}

describe("documentation site stylesheet: heading anchors", () => {
  it("shows a heading's anchor when the keyboard reaches it, not only under the mouse", () => {
    assert.match(rule(".article .anchor:focus-visible"), /opacity: 1;/);
  });
});

describe("documentation site stylesheet: links", () => {
  it("sets the underline off by a share of the text size and strengthens it for the keyboard as for the mouse", () => {
    assert.match(rule(".article a"), /text-underline-offset: 0\.2em;/);
    assert.match(rule(".article a:focus-visible"), /text-decoration-color: var\(--link\);/);
    assert.match(rule(".article a:hover"), /text-decoration-color: var\(--link\);/);
  });
});

describe("documentation site stylesheet: viewport units", () => {
  it("sizes against the visible viewport, so a phone's toolbar never hides the bottom of the search or a sidebar", () => {
    assert.deepEqual([...CSS.matchAll(/[\d.]+vh\b|100vw/g)].map((m) => m[0]), [], "svh, dvh or a percentage instead of vh and 100vw");
    assert.match(rule("#search"), /max-height: min\(36rem, calc\(100dvh - 6rem\)\);/);
    assert.match(rule("body"), /min-height: 100svh;/);
  });
});

describe("documentation site stylesheet: text wrapping", () => {
  it("balances headings and keeps the guide's paragraphs free of a lone last word", () => {
    assert.match(CSS, /\.article h1,\s*\.article h2,\s*\.article h3,\s*\.section-title \{\s*text-wrap: balance;\s*\}/);
    assert.match(CSS, /\.article p,\s*\.article li,\s*\.article blockquote,\s*\.lead \{\s*text-wrap: pretty;\s*\}/);
  });
});

describe("documentation site stylesheet: individual transforms", () => {
  it("lifts buttons and feature cards with translate, from an identity value, and keeps transform for the multi-axis tilt", () => {
    assert.match(rule(".btn-primary"), /translate: 0;/);
    assert.match(rule(".btn-primary:hover"), /translate: 0 -1px;/);
    assert.match(rule(".feature"), /translate: 0;[\s\S]*transition: translate 0\.2s, box-shadow 0\.2s;/);
    assert.match(rule(".feature:hover"), /translate: 0 -2px;/);
    assert.doesNotMatch(CSS, /transform: translateY\(-\d+px\);/);
  });
});
