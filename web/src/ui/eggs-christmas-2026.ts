import { ClickRun, type EggFound, FAST_IDLE_MS, IDLE_MS, IdleWatch, TypedWord, isHatDay, isSleighWord, onSleigh } from "../core/eggs.ts";
import { type EggOf, editionOf, eggPreview, festiveMotionOn, seasonDay } from "../core/seasonal.ts";
import type { AppContext } from "./context.ts";
import { DECOR_STYLES, decorate } from "./decor-christmas-2026.ts";
import { h, svg } from "./dom.ts";

/**
 * The easter eggs of 冬青 Holly and 雪笺 Snow Letter (a lazy chunk, loaded with either theme):
 * five quick clicks on the mark let it snow; snow gathers on the cards of a page left alone, a snowman
 * moves in, and the first touch melts it back; `hohoho` typed outside a field sends a sleigh across; and on 24 and 25 December the mark wears a hat.
 * Setting off the snow or the sleigh is finding the egg (`found`). The rest is decoration: no request, nothing
 * stored, no layout moved, no click or focus taken. Its styles come and go with it, as a constructed stylesheet.
 */

const root = document.documentElement;
const worn = (): boolean => editionOf(root.dataset["theme"])?.id === "christmas-2026";
const SNOW_MS = 9000;
const SLEIGH_MS = 8200;
const FLAKES = 70;

const styles = (growMs: number): string => `
:root{--grow:${growMs}ms;--egg-snow:oklch(97% .008 220);--egg-edge:transparent}
:root[data-scheme=light]{--egg-snow:oklch(82% .05 238);--egg-edge:oklch(58% .07 242/.6)}
.fs-eggs{position:fixed;inset:0;z-index:50;overflow:clip;pointer-events:none;contain:strict}
.fs-flake{position:absolute;top:-16px;left:var(--x);width:var(--s);height:var(--s);opacity:var(--o);animation:egg-fall var(--t) var(--d) linear both,egg-sway 2.6s var(--d) ease-in-out infinite alternate}
span.fs-flake{border-radius:50%;background:var(--egg-snow);box-shadow:0 0 0 .5px var(--egg-edge)}
svg.fs-flake{fill:none;stroke:var(--egg-snow);stroke-linecap:round;filter:drop-shadow(0 0 .5px var(--egg-edge))}
@keyframes egg-fall{to{translate:var(--w) calc(100vh + 32px)}}
@keyframes egg-sway{from{transform:translateX(-9px) rotate(-50deg)}to{transform:translateX(9px) rotate(50deg)}}
.fs-sleigh{fill:var(--ink);stroke:var(--ink)}
#appFooter .fs-sleigh{transition:opacity .5s}
.fs-flown #appFooter .fs-sleigh{opacity:0}
.fs-eggs .fs-sleigh{position:absolute;top:4.5rem;left:0;width:clamp(230px,34vw,400px);filter:drop-shadow(0 1px 3px oklch(20% .02 200/.45));animation:egg-fly 8s linear both}
.fs-eggs .fs-sleigh g{animation:egg-bob 1.3s ease-in-out infinite alternate}
@keyframes egg-fly{from{translate:-100% 34px;rotate:-3deg}50%{translate:calc(50vw - 50%) 0;rotate:0deg}to{translate:100vw 26px;rotate:3deg}}
@keyframes egg-bob{from{translate:0 -2px}to{translate:0 2px}}
`;

const between = (low: number, high: number): number => low + Math.random() * (high - low);

function flake(i: number): Element {
  // Near flakes are larger, quicker and clearer; every fifth is a crystal
  const near = Math.random();
  const crystal = i % 5 === 0;
  const size = crystal ? 9 + near * 7 : 2.5 + near * 4;
  const style = `--x:${between(-4, 100).toFixed(1)}%;--s:${size.toFixed(1)}px;--o:${(0.5 + near * 0.45).toFixed(2)};--w:${between(-40, 70).toFixed(0)}px;--t:${(5.6 - near * 2 + Math.random()).toFixed(2)}s;--d:${between(0, 2.2).toFixed(2)}s`;
  return crystal ? svg("svg", { class: "fs-flake", viewBox: "-6 -6 12 12", style }, svg("path", { d: "M0-5V5M-4.3-2.5 4.3 2.5M-4.3 2.5 4.3-2.5M-1.3-4.2 0-3 1.3-4.2M-1.3 4.2 0 3 1.3 4.2" })) : h("span", { class: "fs-flake", style });
}

/** A silhouette facing right: the sleigh with its driver and sack, two reindeer and the one with the red nose. */
function sleigh(): SVGElement {
  const line = (d: string, width = 1.3): SVGElement => svg("path", { d, fill: "none", "stroke-width": width, "stroke-linecap": "round" });
  const shape = (d: string): SVGElement => svg("path", { d, stroke: "none" });
  const deer = (x: number, y: number): SVGElement[] => {
    const at = (el: SVGElement): SVGElement => {
      el.setAttribute("transform", `translate(${x} ${y})`);
      return el;
    };
    return [
      at(shape("M3 21C6 16 14 16 22 17 27 17 29 14 31 9L34 4C35 2 38 2 40 4L45 8C46 9 45 11 43 11L38 11C38 17 36 22 32 25 26 28 16 26 11 26 6 27 3 25 3 21ZM3 21 0 17 5 18Z")),
      at(line("M30 23 38 26 44 23M28 25 34 31 41 31M8 24 3 30-4 32M11 25 8 33 1 37", 2)),
      at(line("M36 3C33-1 30-2 29-7M33-1 28-1M37 3C37-1 40-3 40-8M38-2 43-4")),
    ];
  };
  return svg(
    "svg",
    { class: "fs-sleigh", viewBox: "-6 -4 276 76" },
    svg(
      "g",
      {},
      shape("M22 36C22 24 27 18 35 18 43 18 47 26 46 38Z"),
      shape("M48 40C47 30 50 24 56 23 62 23 66 28 67 34L76 33 76 36 66 39 66 42 48 44Z"),
      shape("M51 18C50 11 56 6 62 9 60 10 60 11 61 13L62 18ZM51 17H63V20H51Z"),
      svg("circle", { cx: 57, cy: 20, r: 4.6, stroke: "none" }),
      svg("circle", { cx: 49.5, cy: 12.5, r: 1.8, stroke: "none" }),
      shape("M14 28C15 37 20 40 28 40H66C74 40 80 37 83 29 87 40 82 54 70 54H32C20 54 13 44 14 28Z"),
      line("M20 63H78C89 63 92 55 86 51M34 54 32 63M66 54 68 63", 2),
      line("M75 35C110 42 150 34 252 21", 0.8),
      ...deer(112, 24),
      ...deer(162, 19),
      ...deer(212, 13),
      svg("circle", { cx: 257, cy: 22.5, r: 2.4, fill: "oklch(62% .2 22)", stroke: "none" }),
      ...[4, 11, -1, 7].map((x, i) => svg("circle", { cx: x, cy: 34 + i * 7, r: 1.4 - i * 0.2, stroke: "none", opacity: 0.8 - i * 0.15 }))
    )
  );
}

/** Inside the mark's own `<svg>`, which keeps its size: the hat stands over its edge. */
function hat(): SVGElement {
  const white = { fill: "#fbfdfe", stroke: "oklch(70% .03 235/.8)", "stroke-width": 0.8 };
  return svg(
    "svg",
    { class: "fs-hat", x: "30%", y: "-21%", width: "62%", height: "56%", viewBox: "0 0 42 34" },
    svg("path", { fill: "oklch(56% .2 24)", d: "M5 26C6 12 13 3 23 3 32 3 37 10 37 18 34 14 31 13 28 14 30 18 31 22 31 26Z" }),
    svg("path", { fill: "oklch(45% .17 22)", d: "M28 14C25 13 24 10 25 7 26 11 31 12 37 18 34 14 31 13 28 14 30 18 31 22 31 26H27C28 21 28 17 28 14Z" }),
    svg("rect", { ...white, x: 1.5, y: 23, width: 33, height: 8.5, rx: 4.2 }),
    svg("circle", { ...white, cx: 37, cy: 19.5, r: 4 })
  );
}

let running = false;

/** Start the eggs while one of their themes is on; they put themselves away when it is changed. */
export function hatchEggs(ctx: AppContext, found: EggFound<EggOf<"christmas-2026">>): void {
  if (running || !worn()) return;
  running = true;
  const preview = eggPreview(window.location.search, ctx.demo);
  const fast = preview !== null;
  const off = new AbortController();
  const { signal } = off;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(DECOR_STYLES + styles(fast ? 4000 : 14_000));
  document.adoptedStyleSheets.push(sheet);
  const layer = h("div", { class: "fs-eggs", attrs: { "aria-hidden": "true" } });
  document.body.append(layer);

  const still = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  /** Put a scene on the layer until it is over; the same one does not start twice. */
  const play = (name: string, ms: number, draw: () => Element[]): void => {
    if (still() || layer.querySelector(`[data-scene="${name}"]`)) return;
    const scene = h("div", { data: { scene: name } });
    scene.append(...draw());
    layer.append(scene);
    setTimeout(() => scene.remove(), ms);
  };

  const clicks = new ClickRun();
  const onMark = (event: Event): boolean => event.target instanceof Element && event.target.closest("header .fs-mark") !== null;
  document.addEventListener(
    "click",
    (event) => {
      if (!onMark(event) || !clicks.click(event.timeStamp)) return;
      play("snow", SNOW_MS, () => Array.from({ length: FLAKES }, (_, i) => flake(i)));
      found("snow", ctx.tr.pick("圣诞快乐！", "Merry Christmas!"));
    },
    { signal }
  );
  // Quick clicks would select the name beside the mark
  document.addEventListener("mousedown", (event) => onMark(event) && event.detail > 1 && event.preventDefault(), { signal });

  const idle = new IdleWatch(fast ? FAST_IDLE_MS : IDLE_MS, ctx.now());
  const melt = (): void => root.classList.remove("fs-snowed");
  const touched = (): void => {
    idle.touch(ctx.now());
    melt();
  };
  // Not "scroll": the console restores scroll positions by itself when it redraws. The wheel, a finger and the keys say it was a person
  for (const type of ["pointerdown", "keydown", "wheel", "touchmove"] as const) window.addEventListener(type, touched, { signal, capture: true, passive: true });
  window.addEventListener("pointermove", (event) => idle.move(event.screenX, event.screenY, ctx.now()) && melt(), { signal, capture: true, passive: true });

  const word = new TypedWord();
  const ride = (): void => {
    // The one that waits in the footer is away while it crosses the page
    if (!still() && !root.classList.contains("fs-flown")) {
      root.classList.add("fs-flown");
      setTimeout(() => root.classList.remove("fs-flown"), SLEIGH_MS);
    }
    play("sleigh", SLEIGH_MS, () => [sleigh()]);
    found("sleigh", still() ? "Ho ho ho!" : null);
  };
  // The sleigh in the footer takes no click itself (no decoration does): the footer is asked where the click fell
  document.addEventListener(
    "click",
    (event) => {
      if (!(event.target instanceof Element) || event.target.closest("a, button, input, select, textarea, label, dialog")) return;
      for (const waiting of document.querySelectorAll("#appFooter .fs-sleigh")) {
        if (onSleigh(event.clientX, event.clientY, waiting.getBoundingClientRect())) return ride();
      }
    },
    { signal }
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing || event.repeat) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.isContentEditable || target?.closest("input, textarea, select") || document.querySelector("dialog[open]")) return;
      if (word.key(event.key, ctx.now())) ride();
    },
    { signal }
  );
  // A phone has no keys outside a field: the word as the whole content of a search box counts too
  document.addEventListener("input", (event) => event.target instanceof HTMLInputElement && event.target.type === "search" && isSleighWord(event.target.value) && ride(), { signal });

  const marks = document.querySelectorAll(".fs-header .fs-mark, #loginView .fs-mark");
  const decorations = decorate(marks, sleigh);
  const snowfall = (): void => decorations.snowfall(festiveMotionOn(ctx.prefs.festiveMotion, still()));
  snowfall();
  window.matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", snowfall, { signal });
  // Once a second: a page left alone gets its deeper snow, and one left open overnight its hat
  const tick = (): void => {
    if (idle.idle(ctx.now())) root.classList.add("fs-snowed");
    const wear = isHatDay(seasonDay(ctx.now(), preview));
    for (const mark of marks) {
      const on = mark.querySelector(".fs-hat");
      if (wear && !on) mark.append(hat());
      else if (!wear) on?.remove();
    }
  };
  tick();
  const stopTicking = ctx.onTick(tick);

  const watch = new MutationObserver(() => {
    if (worn()) return snowfall();
    watch.disconnect();
    off.abort();
    stopTicking();
    melt();
    root.classList.remove("fs-flown");
    layer.remove();
    decorations.remove();
    for (const mark of marks) mark.querySelector(".fs-hat")?.remove();
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet);
    running = false;
  });
  watch.observe(root, { attributes: true, attributeFilter: ["data-theme", "data-festive-motion"] });
}
