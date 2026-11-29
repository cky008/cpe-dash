import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { APP_ICONS, APP_ICON_BACKGROUND, appIconFiles, renderAppIcon, webManifest } from "../scripts/web-app.ts";

const LOGO = fs.readFileSync("web/brand/logo.svg", "utf8");

describe("web app manifest", () => {
  it("names the console, opens it standalone from where it is served, and lists every icon", () => {
    const manifest = webManifest();
    assert.equal(manifest.name, "烽燧 FengSui");
    assert.equal(manifest.display, "standalone");
    // Relative to the manifest: the daemon serves the console at /, the demo under a sub-path
    assert.equal(manifest.id, "./");
    assert.equal(manifest.start_url, "./");
    assert.equal(manifest.scope, "./");
    assert.deepEqual(
      manifest.icons.map((i) => i.src),
      ["favicon.svg", ...APP_ICONS.filter((i) => i.purpose !== undefined).map((i) => i.file)],
    );
    assert.ok(manifest.icons.some((i) => i.purpose === "maskable" && i.sizes === "512x512"));
    assert.ok(manifest.icons.some((i) => i.purpose === "any" && i.sizes === "192x192"));
  });
});

describe("web app icons", () => {
  const at = (rgba: Uint8Array, pixels: number, x: number, y: number): number[] => [...rgba.subarray((y * pixels + x) * 4, (y * pixels + x) * 4 + 4)];

  it("draws home-screen icons on the console's background, opaque, and leaves the plain ones transparent", () => {
    for (const icon of APP_ICONS) {
      const rgba = renderAppIcon(LOGO, icon.pixels, icon.inset, icon.background);
      assert.equal(rgba.length, icon.pixels * icon.pixels * 4, icon.file);
      const corner = at(rgba, icon.pixels, 0, 0);
      if (icon.background) assert.deepEqual(corner, [...icon.background, 255], `${icon.file}: an opaque corner`);
      else assert.equal(corner[3], 0, `${icon.file}: a transparent corner`);
      assert.ok(rgba.some((v, i) => i % 4 === 3 && v === 255 && rgba[i - 1] !== APP_ICON_BACKGROUND[2]), `${icon.file}: the mark is drawn`);
    }
  });

  it("keeps the maskable icon's mark inside the safe circle a launcher never crops", () => {
    const icon = APP_ICONS.find((i) => i.purpose === "maskable");
    assert.ok(icon?.background);
    const { pixels, inset, background } = icon;
    const rgba = renderAppIcon(LOGO, pixels, inset, background);
    const centre = pixels / 2;
    for (let y = 0; y < pixels; y++) {
      for (let x = 0; x < pixels; x++) {
        const px = at(rgba, pixels, x, y);
        if (px[0] === background[0] && px[1] === background[1] && px[2] === background[2]) continue;
        assert.ok(Math.hypot(x + 0.5 - centre, y + 0.5 - centre) <= pixels * 0.4, `mark pixel at ${x},${y} is outside the safe zone`);
      }
    }
  });

  it("writes each icon as a PNG of its size", () => {
    const files = appIconFiles(LOGO);
    assert.deepEqual([...files.keys()], APP_ICONS.map((i) => i.file));
    for (const icon of APP_ICONS) {
      const png = files.get(icon.file);
      assert.ok(png);
      assert.deepEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47]);
      assert.equal(png.readUInt32BE(16), icon.pixels, icon.file);
      assert.equal(png.readUInt32BE(20), icon.pixels, icon.file);
    }
  });
});

describe("console page: install links", () => {
  it("links the manifest and the iOS home-screen icon, which the build writes next to the page", () => {
    const html = fs.readFileSync("web/index.html", "utf8");
    assert.ok(html.includes('<link rel="manifest" href="/manifest.webmanifest" />'));
    assert.ok(html.includes('<link rel="apple-touch-icon" href="/apple-touch-icon.png" />'));
    const build = fs.readFileSync("scripts/build-web.ts", "utf8");
    assert.match(build, /manifest\.webmanifest/);
    assert.match(build, /appIconFiles\(/);
    // The demo is served under a path: its links are relative, like its favicon
    assert.match(build, /\['href="\/manifest\.webmanifest"', 'href="manifest\.webmanifest"'\]/);
    assert.match(build, /\['href="\/apple-touch-icon\.png"', 'href="apple-touch-icon\.png"'\]/);
  });
});
