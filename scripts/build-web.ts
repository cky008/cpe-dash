import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { type BuildOptions, type Plugin, build } from "esbuild";
import { DEMO_PROTOCOLS_PLUGIN } from "./demo-protocols.ts";
import { DEMO_OPERATIONS_PLUGIN, OPERATION_ROUTES_PLUGIN } from "./operation-routes.ts";
import { injectBrand, readBrandMark } from "./brand.ts";
import { appIconFiles, webManifest } from "./web-app.ts";

/**
 * Build the offline web dashboard into `dist/web/public/` (the daemon's default STATIC_DIR):
 * esbuild bundles and minifies the strict-TypeScript sources, the Tailwind v4 CLI compiles
 * daisyUI themes, and every asset gets a content hash so `index.html` (served `no-cache`) always
 * points at matching files. No CDN, no runtime dependency. `--watch` rebuilds on change.
 *
 * `--demo` builds the static GitHub Pages demo into `dist/demo/` instead: the same console from
 * web/src/demo/main.ts, with FengSui's own services running in the page in front of a demo router
 * (web/src/demo/runtime.ts), relative asset URLs so it works under any path, and a CSP meta tag since
 * Pages sends no headers. Only that bundle gets the stand-ins of web/src/demo/node/ for the Node
 * built-ins the services use; the console's build refuses any `node:` import as before.
 */

const ROOT = process.cwd();
const WEB = path.join(ROOT, "web");
const DEMO = process.argv.includes("--demo");
const OUT = DEMO ? path.join(ROOT, "dist", "demo") : path.join(ROOT, "dist", "web", "public");
const ASSETS = path.join(OUT, "assets");
/** Where web/index.html says which build the page is. */
const BUILD_MARK = "{{BUILD}}";
const ENTRY = DEMO ? path.join(WEB, "src", "demo", "main.ts") : path.join(WEB, "src", "main.ts");
/** The daemon serves the console at `/`; the demo may live under a sub-path (`/fengsui-demo/`). */
const ASSET_PREFIX = DEMO ? "assets/" : "/assets/";
const DEMO_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; require-trusted-types-for 'script'; trusted-types 'none'";
/**
 * Gzipped JS + CSS above this fails the build. The console's is twice its first-paint target (the contract asks for
 * < 80 KB, which the build reports); the demo's also carries FengSui's own services and the demo routers, which load
 * after the console's first paint (446.6 KiB in all at 1.9.0, 470.1 KiB after final-4's fixes, 480.0 KiB after
 * final-7's, when the owner raised the limit to 490, 490.1 KiB with the fixes of the 2026-11 audits under way and
 * about 511 KiB once they are in, so the limit was 520; signing in with linked accounts (GitHub, Cloudflare Access,
 * OpenID Connect) and its settings brought the console to 223.8 KiB and the demo to 522.2 KiB, and the owner let the
 * limits go to 232 and 528; other brands load on demand, with just the simulated ones in the demo).
 */
// The zWRT radio, neighbor and APN additions for #45 bring the Linux demo to 528.8 KiB. Writing an SMS on one
// Telegram card and judging one-time codes by their own wording bring it to 536.9 KiB, and the owner let the limit go
// to 540. The history editor brings the console to 233.2 KiB (Node 26.12.1). Allow the agreed
// extra room for the localized history and reporting panels, still counting all lazy modules.
// The list and schedule guards reached 253,960 bytes on that Node build, 8 bytes above 248 KiB.
// Validating stored reports and history, plus the same multi-step rollback guards
// as the daemon, put the demo at 543.8 KiB on Node 26.12.1. All its lazy code counts.
// Clearing cached charts across consoles after erasure brought the console to
// 250.1 KiB on Node 26.12.1. The owner allows the console cap to grow as needed.
// The themed annual report, calendar and device nicknames brought the
// reviewed demo to 584.1 KiB on Node 26.12.1. The release/readback and cache
// checks pushed it past 592 KiB. Reconciliation of local and router names
// brought it to 600.2 KiB. Incomplete radio readbacks and router identity
// checks took the demo to 604.2 KiB. Per-radio recovery on incomplete
// tables brought it to 608.2 KiB. Keeping device protection and rollback
// status current across slow polls put the console just over 284 KiB on
// Node 26.12.1. Telling a write the router accepted from its effect, the
// year's curves for days the summaries miss and the H168-383 field
// follow-ups took the console to 300.8 KiB and the demo to 635.2 KiB; the
// owner allowed the caps to rise, to 304 KiB and 640 KiB. Experimental
// writes on by default on every model left them at 301.4 KiB and 636.9 KiB.
// The Christmas themes (four palettes at first paint, their decorations and
// easter eggs loaded on demand only while one is worn) bring them to 329.0 KiB
// and 665.4 KiB, so the caps were 332 KiB and 668 KiB. The router's settings in
// one panel (one read for a group, read again every quarter of a minute, and
// once more before a change, which is not made when the router cannot be read)
// bring them to 336.3 KiB and 673.0 KiB; the owner allowed the caps to rise
// where it is needed, so they were 340 KiB and 676 KiB. Reading old history
// from disk and the page that reloads by itself after an upgrade bring them to
// 337.7 KiB and 677.0 KiB: the console's cap stays and the demo's was 684 KiB.
// Going through the public records of other brands' routers again adds driver
// code, which the demo carries and the console does not: ZTE's goform records
// bring the demo to 685.3 KiB, and the written forms tried in turn on ZTE and
// Huawei routers bring it to 695.4 KiB at the end of that series, so the
// demo's cap was 700 KiB. More of what other brands' records hold (answer
// shapes in the device report, NRadio's and FiberHome's further writes, ZTE's
// developer login, the router's own scan for nearby cells) brings the demo to
// 700.5 KiB, most of it the registry's and the catalogue's text, which the
// demo carries with the daemon's services: its cap was 704 KiB. The console is
// at 339.1 KiB under its 340.
// Tokens that expire and can be renewed, with their notices, come with those
// services and bring the demo to 703.5 KiB; the console is at 339.1 KiB.
// A month shown from the router's own count brings the demo to 706.1 KiB, so
// its cap is 712 KiB. The console is at 339.8 KiB and its cap stays at 340.
// The button for the router's own scan in the nearby-cells panel (its dialog,
// waiting state and two messages, in two languages) brings the console to
// 340.3 KiB, so its cap is 341 KiB; the demo is at 707.0 KiB under its 712.
// These are the sizes CI measures, with the zlib a Node from nodejs.org carries.
// A Node linked against the system's zlib (Homebrew's is) reports about 2 KiB
// and 4 KiB less. Keep counting all lazy code.
const GZIP_BUDGET_BYTES = (DEMO ? 712 : 341) * 1024;
const GZIP_TARGET_BYTES = 80 * 1024;

function contentHash(bytes: Buffer | string): string {
  return crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 10);
}

function emit(name: string, ext: string, bytes: Buffer | string): string {
  const file = `${name}.${contentHash(bytes)}.${ext}`;
  fs.writeFileSync(path.join(ASSETS, file), bytes);
  return `${ASSET_PREFIX}${file}`;
}

const DEMO_NODE = path.join(WEB, "src", "demo", "node");
/** The Node built-ins the daemon's services import, and the demo's stand-in for each. */
const DEMO_NODE_MODULES: Readonly<Record<string, string>> = {
  "node:async_hooks": "async-hooks.ts",
  "node:crypto": "crypto.ts",
  "node:events": "events.ts",
  "node:fs": "fs.ts",
  "node:fs/promises": "fs-promises.ts",
  "node:net": "net.ts",
  "node:path": "path.ts",
  "node:url": "url.ts",
};
/** In the demo bundle a Node built-in is its stand-in; one without a stand-in fails the build, naming who imports it. */
const DEMO_NODE_PLUGIN: Plugin = {
  name: "demo-node-stand-ins",
  setup(b) {
    b.onResolve({ filter: /^node:/ }, (args) => {
      const file = DEMO_NODE_MODULES[args.path];
      if (file === undefined) return { errors: [{ text: `${args.path} has no stand-in in the demo (web/src/demo/node/); imported by ${path.relative(ROOT, args.importer)}` }] };
      return { path: path.join(DEMO_NODE, file) };
    });
  },
};

const ESBUILD_COMMON: BuildOptions = {
  bundle: true,
  platform: "browser",
  target: ["es2022", "safari16.4"],
  minify: true,
  legalComments: "none",
  charset: "utf8",
  logLevel: "warning",
  // The REST client's routes as a constant: the operation registry's words stay out of the console
  plugins: DEMO ? [OPERATION_ROUTES_PLUGIN, DEMO_OPERATIONS_PLUGIN, DEMO_PROTOCOLS_PLUGIN, DEMO_NODE_PLUGIN] : [OPERATION_ROUTES_PLUGIN],
  // The globals the services find in Node (Buffer, process, a Response that keeps Set-Cookie)
  ...(DEMO ? { inject: [path.join(DEMO_NODE, "globals.ts")] } : {}),
};

/** The pre-paint boot script: one classic (non-module) file. */
async function bundleBoot(): Promise<string> {
  const result = await build({ ...ESBUILD_COMMON, entryPoints: [path.join(WEB, "src", "boot.ts")], format: "iife", write: false });
  const js = result.outputFiles?.[0]?.text;
  if (js === undefined) throw new Error("esbuild produced no output for boot.ts");
  return js;
}

/**
 * The app as ES modules with code splitting: the SMS centre, controls drawer and cell-lock form are
 * separate chunks loaded on first use. Returns the entry URL and every emitted file.
 */
type ChunkRole = "eager" | "locale" | "settings-locale" | "panels-locale" | "lazy";

/**
 * esbuild keeps a chunk for a shared module even when tree shaking leaves nothing of it in the console (the
 * validation errors are thrown by the daemon's code paths only), and every chunk that imports it then fetches
 * an empty file. These modules have no side effects, so an unused import of them can go.
 */
const SIDE_EFFECT_FREE: ReadonlySet<string> = new Set([path.join(ROOT, "src", "control-error.ts")]);
const SIDE_EFFECT_FREE_PLUGIN: Plugin = {
  name: "side-effect-free",
  setup(b) {
    b.onResolve({ filter: /^\.\.?\/.*\.ts$/ }, (args) => {
      const resolved = path.resolve(args.resolveDir, args.path);
      return SIDE_EFFECT_FREE.has(resolved) ? { path: resolved, sideEffects: false } : undefined;
    });
  },
};

async function bundleApp(): Promise<{ entryUrl: string; preloadUrls: string[]; files: Array<{ name: string; text: string; role: ChunkRole }> }> {
  const result = await build({
    ...ESBUILD_COMMON,
    entryPoints: { app: ENTRY },
    format: "esm",
    splitting: true,
    outdir: ASSETS,
    entryNames: "[name].[hash]",
    chunkNames: "chunk.[hash]",
    write: false,
    metafile: true,
    plugins: [...(ESBUILD_COMMON.plugins ?? []), SIDE_EFFECT_FREE_PLUGIN],
  });
  // Dynamic-import targets are entry points in the metafile too: match the entry itself
  const outputs = result.metafile?.outputs ?? {};
  const mainEntry = path.relative(ROOT, ENTRY);
  const entryKey = Object.keys(outputs).find((key) => outputs[key]?.entryPoint === mainEntry);
  if (!entryKey) throw new Error(`esbuild produced no entry chunk for ${mainEntry}`);
  // First paint = the entry plus everything it imports statically (chunks behind import() load later)
  const eager = new Set<string>();
  const visit = (key: string): void => {
    if (eager.has(key)) return;
    eager.add(key);
    for (const imp of outputs[key]?.imports ?? []) {
      if (imp.kind === "import-statement") visit(imp.path);
    }
  };
  visit(entryKey);
  const files: Array<{ name: string; text: string; role: ChunkRole }> = [];
  for (const file of result.outputFiles ?? []) {
    const name = path.basename(file.path);
    const key = path.relative(ROOT, file.path);
    // The page, its panels and Settings each load just one language.
    const entry = outputs[key]?.entryPoint;
    const role: ChunkRole = eager.has(key) ? "eager"
      : /\/i18n\/panels-(?:en|zh-CN)\.ts$/.test(entry ?? "") ? "panels-locale"
      : /\/i18n\/settings-(?:en|zh-CN)\.ts$/.test(entry ?? "") ? "settings-locale"
      : /\/i18n\/(?:en|zh-CN)\.ts$/.test(entry ?? "") ? "locale" : "lazy";
    // A request for nothing: find the module that left it (metafile inputs) and keep its import out
    if (file.text.trim() === "") throw new Error(`esbuild emitted an empty chunk ${name}; add the module it came from to SIDE_EFFECT_FREE`);
    files.push({ name, text: file.text, role });
    fs.writeFileSync(path.join(ASSETS, name), file.text);
  }
  // The entry's static imports, which the browser would otherwise find only once the entry has been parsed
  const preloadUrls = [...eager].filter((key) => key !== entryKey).map((key) => `${ASSET_PREFIX}${path.basename(key)}`);
  return { entryUrl: `${ASSET_PREFIX}${path.basename(entryKey)}`, preloadUrls, files };
}

function compileCss(): string {
  const tmp = path.join(OUT, ".tailwind.css");
  const bin = path.join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "tailwindcss.cmd" : "tailwindcss");
  const run = spawnSync(bin, ["-i", path.join(WEB, "styles.css"), "-o", tmp, "--minify"], { cwd: ROOT, encoding: "utf8" });
  if (run.status !== 0) {
    throw new Error(`tailwindcss failed (${run.status}):\n${run.stderr}`);
  }
  const css = fs.readFileSync(tmp, "utf8");
  fs.rmSync(tmp);
  return css;
}

async function buildOnce(): Promise<void> {
  const started = Date.now();
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(ASSETS, { recursive: true });

  const [app, bootJs] = await Promise.all([bundleApp(), bundleBoot()]);
  const appCss = compileCss();

  const urls = {
    "{{APP_JS}}": app.entryUrl,
    // Read by the boot script, which preloads them only for a signed-in visit (web/src/core/preload.ts)
    "{{MODULE_PRELOADS}}": app.preloadUrls.join(" "),
    "{{BOOT_JS}}": emit("boot", "js", bootJs),
    "{{APP_CSS}}": emit("app", "css", appCss),
  };
  // The logo has one source; the page gets its symbol, the favicon is the file itself
  const brand = readBrandMark(fs.readFileSync(path.join(WEB, "brand", "logo.svg"), "utf8"));
  let html = injectBrand(fs.readFileSync(path.join(WEB, "index.html"), "utf8"), brand);
  for (const [placeholder, url] of Object.entries(urls)) {
    if (!html.includes(placeholder)) throw new Error(`web/index.html lacks ${placeholder}`);
    html = html.replaceAll(placeholder, url);
  }
  // The page names its own build: a digest of everything it is and every hashed file it names. A page left
  // open over an upgrade compares it with the page being served and reloads by itself (web/src/core/new-build.ts)
  if (!html.includes(BUILD_MARK)) throw new Error(`web/index.html lacks ${BUILD_MARK}`);
  html = html.replaceAll(BUILD_MARK, crypto.createHash("sha256").update(html).digest("hex").slice(0, 16));
  if (DEMO) html = demoHtml(html);
  fs.writeFileSync(path.join(OUT, "index.html"), html);
  // Pages would otherwise run the site through Jekyll
  if (DEMO) fs.writeFileSync(path.join(OUT, ".nojekyll"), "");
  fs.writeFileSync(path.join(OUT, "favicon.svg"), brand.svg);
  // Installable: the manifest and its icons, drawn from the same logo (scripts/web-app.ts)
  fs.writeFileSync(path.join(OUT, "manifest.webmanifest"), `${JSON.stringify(webManifest(), null, 2)}\n`);
  for (const [file, png] of appIconFiles(brand.svg)) fs.writeFileSync(path.join(OUT, file), png);
  // The licenses of Tailwind CSS, daisyUI and Lucide travel with every copy of the console
  fs.copyFileSync(path.join(ROOT, "THIRD_PARTY_NOTICES.md"), path.join(OUT, "THIRD_PARTY_NOTICES.txt"));

  const gzipKiB = (text: string): number => zlib.gzipSync(text, { level: 9 }).length / 1024;
  const report = (name: string, text: string, role: ChunkRole): number => {
    const gz = gzipKiB(text);
    const tag = role === "eager" ? "" : `  (${role})`;
    console.log(`  ${name.padEnd(24)} ${(Buffer.byteLength(text) / 1024).toFixed(1).padStart(7)} KiB  gzip ${gz.toFixed(1).padStart(6)} KiB${tag}`);
    return gz;
  };
  let firstPaint = report("index.html", html, "eager") + report(path.basename(urls["{{BOOT_JS}}"]), bootJs, "eager") + report(path.basename(urls["{{APP_CSS}}"]), appCss, "eager");
  let largestLocale = 0;
  let largestSettingsLocale = 0;
  let largestPanelsLocale = 0;
  let lazy = 0;
  for (const file of app.files) {
    const gz = report(file.name, file.text, file.role);
    if (file.role === "eager") firstPaint += gz;
    else if (file.role === "locale") largestLocale = Math.max(largestLocale, gz);
    else if (file.role === "panels-locale") largestPanelsLocale = Math.max(largestPanelsLocale, gz);
    else if (file.role === "settings-locale") largestSettingsLocale = Math.max(largestSettingsLocale, gz);
    else lazy += gz;
  }
  // Count the larger language at each stage, even if a different one is larger for Settings.
  firstPaint += largestLocale;
  lazy += largestSettingsLocale + largestPanelsLocale;
  const note = firstPaint * 1024 <= GZIP_TARGET_BYTES ? "within" : "above";
  console.log(
    `  first paint ${firstPaint.toFixed(1)} KiB gzip incl. one language (${note} the ${GZIP_TARGET_BYTES / 1024} KiB target) + ${lazy.toFixed(1)} KiB on demand; built in ${Date.now() - started} ms -> ${path.relative(ROOT, OUT)}`
  );
  if ((firstPaint + lazy) * 1024 > GZIP_BUDGET_BYTES) {
    throw new Error(`Web bundle is ${(firstPaint + lazy).toFixed(1)} KiB gzipped, over the ${GZIP_BUDGET_BYTES / 1024} KiB budget`);
  }
}

/** Page tweaks for the static demo: relative favicon and install links, CSP, demo title, footer link to the demo repo. */
function demoHtml(html: string): string {
  const swaps: ReadonlyArray<readonly [string, string]> = [
    // The boot script reads it before anything else runs: `?eggs=` previews the seasonal themes here only
    ['<html lang="zh-CN"', '<html data-demo lang="zh-CN"'],
    ['href="/favicon.svg"', 'href="favicon.svg"'],
    ['href="/manifest.webmanifest"', 'href="manifest.webmanifest"'],
    ['href="/apple-touch-icon.png"', 'href="apple-touch-icon.png"'],
    ["<title>烽燧 FengSui</title>", `<title>烽燧 FengSui · Demo</title>\n    <meta http-equiv="Content-Security-Policy" content="${DEMO_CSP}" />`],
    ['href="https://github.com/cky008/cpe-dash"', 'href="https://github.com/cky008/fengsui-demo"'],
  ];
  let out = html;
  for (const [from, to] of swaps) {
    if (!out.includes(from)) throw new Error(`web/index.html lacks ${from} (demo build)`);
    out = out.replace(from, to);
  }
  return out;
}

async function watch(): Promise<void> {
  await buildOnce().catch((err: unknown) => console.error(err instanceof Error ? err.message : err));
  let timer: ReturnType<typeof setTimeout> | null = null;
  const rebuild = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      buildOnce().catch((err: unknown) => console.error(err instanceof Error ? err.message : err));
    }, 120);
  };
  for (const dir of [WEB, path.join(ROOT, "src")]) {
    fs.watch(dir, { recursive: true }, rebuild);
  }
  console.log("Watching web/ and src/ for changes…");
}

if (process.argv.includes("--watch")) {
  await watch();
} else {
  await buildOnce();
}
