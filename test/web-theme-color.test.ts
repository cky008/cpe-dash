import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { syncThemeColor } from "../web/src/core/theme-color.ts";

describe("syncThemeColor", () => {
  it("sets every theme-color meta to the page's background, so the toolbar follows a theme that differs from the system", () => {
    const metas = [{ content: "#f6f7f9" }, { content: "#121214" }];
    syncThemeColor(metas, " oklch(18.4% 0.004 285)");
    assert.deepEqual(metas.map((m) => m.content), ["oklch(18.4% 0.004 285)", "oklch(18.4% 0.004 285)"]);
  });

  it("leaves the metas alone when the stylesheet hasn't given a background yet", () => {
    const metas = [{ content: "#f6f7f9" }];
    syncThemeColor(metas, "");
    assert.deepEqual(metas, [{ content: "#f6f7f9" }]);
  });

  it("starts from the default themes' backgrounds in the page, one per system scheme", () => {
    const html = fs.readFileSync("web/index.html", "utf8");
    assert.ok(html.includes('<meta name="theme-color" content="#f6f7f9" media="(prefers-color-scheme: light)" />'));
    assert.ok(html.includes('<meta name="theme-color" content="#121214" media="(prefers-color-scheme: dark)" />'));
    assert.match(fs.readFileSync("web/src/ui/theme.ts", "utf8"), /syncThemeColor\(/);
  });
});
