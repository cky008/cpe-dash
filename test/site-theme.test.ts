import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { THEME_COLORS, THEME_KEY, applySiteTheme, resolveSiteTheme, storedSiteTheme } from "../web/site/theme.ts";

describe("documentation site theme", () => {
  it("follows the reader's choice, and the system when there is none", () => {
    assert.equal(resolveSiteTheme("dark", false), "dark");
    assert.equal(resolveSiteTheme("light", true), "light");
    assert.equal(resolveSiteTheme(null, true), "dark");
    assert.equal(resolveSiteTheme("sepia", false), "light", "an unknown value counts as no choice");
  });

  it("reads the saved choice, and none where storage is blocked", () => {
    assert.equal(storedSiteTheme(() => ({ getItem: (key: string) => (key === THEME_KEY ? "dark" : null) })), "dark");
    assert.equal(
      storedSiteTheme(() => {
        throw new DOMException("The operation is insecure.", "SecurityError");
      }),
      null,
    );
  });

  it("paints the page and the browser's toolbar the chosen theme's colour, whatever the system's", () => {
    const dataset: Record<string, string> = {};
    const metas = [{ content: THEME_COLORS.light }, { content: THEME_COLORS.dark }];
    applySiteTheme({ dataset }, metas, "dark");
    assert.equal(dataset["theme"], "dark");
    assert.deepEqual(metas.map((m) => m.content), [THEME_COLORS.dark, THEME_COLORS.dark], "both media variants: the choice overrides the system");
    applySiteTheme({ dataset }, metas, "light");
    assert.deepEqual(metas.map((m) => m.content), [THEME_COLORS.light, THEME_COLORS.light]);
  });
});
