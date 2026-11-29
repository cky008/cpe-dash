import { type Rgb, encodeRgbaPng, markPaths, renderPaths } from "./brand-icon.ts";

/**
 * The console as an installable web app (scripts/build-web.ts writes these next to index.html): the manifest and
 * its PNG icons, drawn from the master logo (web/brand/logo.svg) with the same dependency-free renderer as the
 * Claude Desktop extension's icons. A browser offers to install only over HTTPS (or on localhost); iOS adds a
 * home-screen icon over plain HTTP too, from apple-touch-icon.png.
 */

/** The default theme's page background (素笺, `--page-bg` in web/styles.css), behind the opaque icons. */
export const APP_ICON_BACKGROUND: Rgb = [0xf6, 0xf7, 0xf9];
const BACKGROUND_HEX = `#${APP_ICON_BACKGROUND.map((c) => c.toString(16).padStart(2, "0")).join("")}`;

export interface AppIcon {
  file: string;
  pixels: number;
  /** Share of the side left empty on each edge. */
  inset: number;
  /** Opaque behind the mark, or `null` for a transparent icon. */
  background: Rgb | null;
  /** In the manifest with this purpose; `undefined`: linked from index.html only. */
  purpose?: "any" | "maskable";
}

export const APP_ICONS: ReadonlyArray<AppIcon> = [
  { file: "icon-192.png", pixels: 192, inset: 0.06, background: null, purpose: "any" },
  { file: "icon-512.png", pixels: 512, inset: 0.06, background: null, purpose: "any" },
  // A launcher may crop to any shape inside a circle of 40% the side: the mark's square fits in it
  { file: "icon-maskable-512.png", pixels: 512, inset: 0.22, background: APP_ICON_BACKGROUND, purpose: "maskable" },
  // iOS fills a transparent icon with black and rounds the corners itself
  { file: "apple-touch-icon.png", pixels: 180, inset: 0.12, background: APP_ICON_BACKGROUND },
];

/** The light-theme mark, `inset` in from each edge of a `pixels` square, over `background` (source-over) or none. */
export function renderAppIcon(svg: string, pixels: number, inset: number, background: Rgb | null): Uint8Array {
  const inner = Math.round(pixels * (1 - 2 * inset));
  const offset = Math.floor((pixels - inner) / 2);
  const mark = renderPaths(markPaths(svg, "light"), 100, inner);
  const out = new Uint8Array(pixels * pixels * 4);
  if (background) {
    for (let i = 0; i < pixels * pixels; i++) out.set([...background, 255], i * 4);
  }
  for (let y = 0; y < inner; y++) {
    for (let x = 0; x < inner; x++) {
      const src = (y * inner + x) * 4;
      const a = (mark[src + 3] ?? 0) / 255;
      if (a === 0) continue;
      const dst = ((y + offset) * pixels + x + offset) * 4;
      const below = (out[dst + 3] ?? 0) / 255;
      const alpha = a + below * (1 - a);
      for (let ch = 0; ch < 3; ch++) out[dst + ch] = Math.round(((mark[src + ch] ?? 0) * a + (out[dst + ch] ?? 0) * below * (1 - a)) / alpha);
      out[dst + 3] = Math.round(alpha * 255);
    }
  }
  return out;
}

/** Each icon file's PNG bytes, in APP_ICONS order. */
export function appIconFiles(svg: string): Map<string, Buffer> {
  return new Map(APP_ICONS.map((icon) => [icon.file, encodeRgbaPng(icon.pixels, icon.pixels, renderAppIcon(svg, icon.pixels, icon.inset, icon.background))]));
}

export interface WebManifest {
  id: string;
  name: string;
  short_name: string;
  lang: string;
  start_url: string;
  scope: string;
  display: "standalone";
  background_color: string;
  theme_color: string;
  icons: Array<{ src: string; sizes: string; type: string; purpose: "any" | "maskable" }>;
}

/** manifest.webmanifest. Its addresses are relative to it, so it serves the console at / and the demo under a path. */
export function webManifest(): WebManifest {
  return {
    id: "./",
    name: "烽燧 FengSui",
    short_name: "烽燧",
    lang: "zh-CN",
    start_url: "./",
    scope: "./",
    display: "standalone",
    background_color: BACKGROUND_HEX,
    theme_color: BACKGROUND_HEX,
    icons: [
      { src: "favicon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
      ...APP_ICONS.flatMap((icon) => (icon.purpose ? [{ src: icon.file, sizes: `${icon.pixels}x${icon.pixels}`, type: "image/png", purpose: icon.purpose }] : [])),
    ],
  };
}
