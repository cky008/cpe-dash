import { CARD_STYLES } from "./decor-christmas-2026-cards.ts";
import { h, svg } from "./dom.ts";

/**
 * How 冬青 Holly (the night) and 雪笺 Snow Letter (the day) dress the console (part of the edition's lazy chunk).
 * Both have the string of lights under the header, the candy-cane ring round the page that is open, the snow behind
 * the cards and the small things that stand on them (decor-christmas-2026-cards.ts). The night adds its winter scene
 * at the foot of the page, a ribbon on the report banner, a bulb before each title and the candy-cane mark. The day
 * is a Christmas card: a berry before each title, a sprig on the banner, a line of pines at the foot, snow and one
 * sparkle on the mark. Readings, tables and forms stay as they are; nothing takes a click or a focus or moves the
 * layout, and with reduced motion everything holds still. The palettes are in web/styles.css.
 */

/** Red, green, gold and blue, in the order the lights hang and the night's card titles take them: lit at night, glass by day. */
const LIGHTS = ["#ff5a4f", "#3fdc8c", "#ffc94d", "#58b4ff"] as const;
const GLASS = ["#cf322e", "#2b7d55", "#dda431", "#4388c2"] as const;

const picture = (width: number, height: number, body: string): string => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}' viewBox='0 0 ${width} ${height}'>${body}</svg>`)}")`;
const n = (value: number): string => String(Math.round(value * 10) / 10);

/** Repeatable chance: every visit gets the same drifts. */
function chance(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
}

const DRIFT_WIDTH = 1700;
/** The snow of a page left alone: one long gentle drift, each card showing its own stretch. The card's edge is 11 px down. */
const drift = (snow: string, shade: string): string => {
  const at = (x: number): number => 5.5 - 2.4 * Math.sin(x / 97) - 1.6 * Math.sin(x / 41 + 1);
  const points = Array.from({ length: DRIFT_WIDTH / 20 + 1 }, (_, i) => `${i * 20} ${at(i * 20).toFixed(1)}`);
  return picture(DRIFT_WIDTH, 14, `<linearGradient id='g' x2='0' y2='1'><stop stop-color='${snow}'/><stop offset='1' stop-color='${shade}'/></linearGradient><path fill='url(#g)' d='M0 12.5L${points.join("L")}V12.5Z'/>`);
};

const snowman = picture(
  44,
  56,
  "<g stroke='#9fb6c7' stroke-width='.7'><circle cx='22' cy='43' r='12.5' fill='#fdfeff'/><circle cx='22' cy='25' r='8.8' fill='#fdfeff'/></g><path d='M10 37 2 30M34 37 42 31' stroke='#7a5a43' stroke-width='1.6' stroke-linecap='round'/><path fill='#d23a35' d='M13.5 30.5C19 34 25 34 30.5 30.5L31 34C28 36 26 36 25 36L27 44 22.5 43.5 21.5 36.5C18 36.5 15 35.5 13 34Z'/><path fill='#26343a' d='M14 16.5H30V18.6H14ZM16.5 6H27.5V17H16.5Z'/><path fill='#d23a35' d='M16.5 13H27.5V16H16.5Z'/><g fill='#26343a'><circle cx='19' cy='23' r='1.1'/><circle cx='25' cy='23' r='1.1'/><circle cx='22' cy='43' r='1.1'/><circle cx='22' cy='48.5' r='1.1'/></g><path fill='#ef8a35' d='M21.6 25.2 29 27 21.8 27.6Z'/>"
);

/** A string of lights, 288 px to a repeat, that fits between the header's buttons and the page: the wire with its bulbs, then each colour's light alone. */
const BULBS = LIGHTS.map((color, i) => {
  const x = 36 + i * 72;
  return { x, y: 1 + 24 * (x / 288) * (1 - x / 288), color, glass: GLASS[i] ?? color };
});
const HANG = 24;
const lightOf = ({ x, y, color }: (typeof BULBS)[number]): string =>
  picture(288, HANG, `<radialGradient id='g'><stop stop-color='${color}' stop-opacity='.55'/><stop offset='1' stop-color='${color}' stop-opacity='0'/></radialGradient><circle cx='${x}' cy='${y + 8}' r='10' fill='url(#g)'/><ellipse cx='${x}' cy='${y + 8}' rx='3.7' ry='5' fill='${color}'/><ellipse cx='${x - 1.1}' cy='${y + 6.4}' rx='1' ry='1.7' fill='#fff' opacity='.7'/>`);
const wire = (cord: string, bulb: (b: (typeof BULBS)[number]) => string): string =>
  picture(288, HANG, `<path d='M0 1Q144 13 288 1' fill='none' stroke='${cord}' stroke-width='1.2'/>${BULBS.map((b) => `${bulb(b)}<path fill='${cord}' d='M${b.x - 2} ${b.y - 0.4}h4v4h-4z'/>`).join("")}`);
const nightWire = wire("#4d6a5e", ({ x, y, color }) => `<ellipse cx='${x}' cy='${y + 8}' rx='3.7' ry='5' fill='${color}' opacity='.5'/>`);
const dayWire = wire("#3d6b54", ({ x, y, glass }) => `<ellipse cx='${x}' cy='${y + 8}' rx='3.7' ry='5' fill='${glass}'/><path d='M${x + 1.8} ${y + 11}q1.4-2 .9-4.6' fill='none' stroke='#fff' stroke-width='.8' stroke-linecap='round' opacity='.45'/><ellipse cx='${x - 1.2}' cy='${y + 6.2}' rx='1' ry='1.8' fill='#fff' opacity='.85'/>`);

/** The night's snow far behind the cards: thin and slow, in a tile that falls by its own height. */
const FLURRY_HEIGHT = 560;
const flurry = (seed: number, count: number, size: number): string => {
  const next = chance(seed);
  return picture(480, FLURRY_HEIGHT, Array.from({ length: count }, () => `<circle cx='${(8 + next() * 464).toFixed(0)}' cy='${(8 + next() * (FLURRY_HEIGHT - 16)).toFixed(0)}' r='${(size * (0.6 + next() * 0.6)).toFixed(1)}' fill='#e8f2f8' opacity='${(0.35 + next() * 0.5).toFixed(2)}'/>`).join(""));
};
/** The day's snow: white on cream shows by a soft cool rim. One flake to a tile, three tiles to a depth whose heights divide its fall, so no row and no seam shows. */
const flakeAt = (x: number, y: number, r: number, depth: string): string => `radial-gradient(circle at ${x}% ${y}%,var(${depth}) 0 ${r}px,var(--rim) ${n(r + 0.2)}px,#0000 ${n(r + 3.2)}px)`;
const DAY_FAR = [flakeAt(18, 22, 1.6, "--far"), flakeAt(71, 64, 1.3, "--far"), flakeAt(44, 83, 1.9, "--far")].join(",");
const DAY_NEAR = [flakeAt(33, 28, 3, "--near"), flakeAt(79, 71, 2.5, "--near"), flakeAt(12, 58, 3.6, "--near")].join(",");

const bow = picture(
  92,
  58,
  "<path fill='#b3262a' d='M42 30 27 54 35 52 39 56 48 32ZM50 30 65 54 57 52 53 56 44 32Z'/><path fill='#d63a35' d='M46 26C36 6 12-2 6 10S22 38 46 26ZM46 26C56 6 80-2 86 10S70 38 46 26Z'/><path fill='#a92024' d='M46 26C34 14 20 10 15 15S28 29 46 26ZM46 26C58 14 72 10 77 15S64 29 46 26Z'/><rect fill='#e34a43' x='38.5' y='18' width='15' height='16' rx='5'/>"
);
const crystal = picture(24, 24, "<path fill='none' stroke='#000' stroke-width='2' stroke-linecap='round' d='M12 2v20M3.3 7l17.4 10M3.3 17 20.7 7M9 3.5l3 2.5 3-2.5M9 20.5l3-2.5 3 2.5'/>");

/** The day's line of pines, used as a mask so it takes one colour; three are lit and the tallest wears a star. */
const PINES_WIDTH = 560;
const PINES_HEIGHT = 64;
const PINES: ReadonlyArray<readonly [number, number, number]> = [[22, 30, 22], [58, 46, 30], [94, 24, 18], [138, 56, 36], [186, 32, 24], [226, 20, 16], [266, 44, 30], [316, 60, 38], [366, 28, 22], [406, 40, 28], [446, 22, 18], [492, 50, 34], [536, 26, 20]];
const LIT_PINES: ReadonlyArray<readonly [number, number]> = [[138, 56], [316, 60], [492, 50]];
const pine = ([cx, height, width]: readonly [number, number, number]): string => {
  const y = (f: number): string => n(PINES_HEIGHT - 2 - height * f);
  const x = (f: number): string => n(cx + width * f);
  return `M${n(cx)} ${y(1)}L${x(0.3)} ${y(0.6)}L${x(0.15)} ${y(0.6)}L${x(0.4)} ${y(0.3)}L${x(0.21)} ${y(0.3)}L${x(0.5)} ${y(0)}L${x(-0.5)} ${y(0)}L${x(-0.21)} ${y(0.3)}L${x(-0.4)} ${y(0.3)}L${x(-0.15)} ${y(0.6)}L${x(-0.3)} ${y(0.6)}Z`;
};
const sparkle = (cx: number, top: number): string => `M${n(cx)} ${n(top - 7)}Q${n(cx + 0.7)} ${n(top - 3.7)} ${n(cx + 4)} ${n(top - 3)}Q${n(cx + 0.7)} ${n(top - 2.3)} ${n(cx)} ${n(top + 1)}Q${n(cx - 0.7)} ${n(top - 2.3)} ${n(cx - 4)} ${n(top - 3)}Q${n(cx - 0.7)} ${n(top - 3.7)} ${n(cx)} ${n(top - 7)}Z`;
const TOP_STAR = sparkle(316, PINES_HEIGHT - 62);
const pines = picture(PINES_WIDTH, PINES_HEIGHT, `<path d='${PINES.map(pine).join("")}${TOP_STAR}'/><rect y='${PINES_HEIGHT - 2}' width='${PINES_WIDTH}' height='2'/>`);
const pineLights = ((): string => {
  const spots = [[-0.1, 0.72], [0.12, 0.52], [-0.2, 0.4], [0.24, 0.22], [-0.3, 0.12], [0.02, 0.2]] as const;
  const dots = LIT_PINES.flatMap(([cx, height], tree) => spots.map(([fx, fy], i) => `<circle cx='${n(cx + height * 0.62 * fx)}' cy='${n(PINES_HEIGHT - 2 - height * fy)}' r='1.35' fill='${(i + tree) % 3 === 0 ? "#c99a2e" : "#c8332b"}'/>`));
  return picture(PINES_WIDTH, PINES_HEIGHT, `${dots.join("")}<path fill='#c99a2e' d='${TOP_STAR}'/>`);
})();

/** The day's sprig on the report banner: a curved twig, its needles and three berries. */
const sprig = ((): string => {
  const at = (t: number, a: number, b: number, c: number): number => (1 - t) ** 2 * a + 2 * (1 - t) * t * b + t * t * c;
  const slope = (t: number, a: number, b: number, c: number): number => 2 * (1 - t) * (b - a) + 2 * t * (c - b);
  let needles = "";
  for (let t = 0.2; t <= 0.985; t += 0.052) {
    const angle = Math.atan2(slope(t, 58, 56, 14), slope(t, 10, 66, 116));
    const length = 15 * (1 - 0.5 * t);
    for (const turn of [-0.8, 0.8]) needles += `M${n(at(t, 10, 66, 116))} ${n(at(t, 58, 56, 14))}l${n(Math.cos(angle + turn) * length)} ${n(Math.sin(angle + turn) * length)}`;
  }
  const berries = ([[18, 52, 5.2], [28, 60, 4.6], [27, 47, 4.2]] as const).map(([x, y, r]) => `<circle cx='${x}' cy='${y}' r='${r}' fill='#c8332b'/><circle cx='${n(x - r * 0.32)}' cy='${n(y - r * 0.36)}' r='${n(r * 0.26)}' fill='#ee9b90'/>`);
  return picture(128, 68, `<g fill='none' stroke='#2f6b4f' stroke-linecap='round'><path stroke-width='2.2' d='M10 58Q66 56 116 14'/><path stroke-width='1.9' d='${needles}'/></g>${berries.join("")}`);
})();

const stripes = (step: number): string => `repeating-linear-gradient(-55deg,#d42f2c 0 ${step}px,#fff ${step}px ${step * 2}px)`;
const bulbs = (color: string, ...cards: string[]): string => `${cards.map((id) => `#${id} .fs-card-title`).join(",")}{--bulb:${color}}`;
const LIGHT = ":root[data-scheme=light]";
const NIGHT = ":root:not([data-scheme=light])";

export const DECOR_STYLES = `
:root{--drift:${drift("#dce7ef", "#a9bfce")};--ink:oklch(90% .02 215)}
${LIGHT}{--drift:${drift("#fdfeff", "#cbdae7")};--ink:oklch(36% .08 160)}
@keyframes xmas-in{from{opacity:0}}
.xmas{pointer-events:none;animation:xmas-in .9s both}

.fs-card:not(.overflow-hidden)::before{content:"";position:absolute;z-index:1;top:-12px;inset-inline:5px;height:14px;pointer-events:none;background:var(--drift) var(--lie,0) 0/${DRIFT_WIDTH}px 14px;border-radius:40px 40px 8px 8px/12px 12px 3px 3px;transform-origin:50% 100%;opacity:0;scale:1 .2;transition:scale .7s,opacity .7s}
#caCard{--lie:-410px}#analysisCard{--lie:-980px}#identityCard{--lie:-640px}#networkCard{--lie:-1210px}#rfCard{--lie:-220px}#trafficCard{--lie:-830px}
.fs-snowed .fs-card::before{opacity:1;scale:1;transition:scale var(--grow) ease-out,opacity calc(var(--grow)*.4)}
@media (min-width:80rem){#rfCard .fs-card-title::after{content:"";position:absolute;z-index:1;left:27%;top:-52px;width:44px;height:56px;pointer-events:none;background:${snowman};opacity:0;scale:.4;transform-origin:50% 95%;transition:opacity .5s,scale .5s}.fs-snowed #rfCard .fs-card-title::after{opacity:1;scale:1;transition:opacity .8s calc(var(--grow)*.8),scale 1s calc(var(--grow)*.8) cubic-bezier(.3,1.5,.6,1)}}
${LIGHT} .fs-card::before{filter:drop-shadow(0 .5px .6px oklch(52% .05 245/.55))}

.fs-header{border-bottom-color:#0000}
.xmas-hang{position:relative;z-index:31;height:0}
.xmas-hang i{position:absolute;inset:-8px 0 auto;height:${HANG}px;background:var(--at) 50% 0/288px ${HANG}px repeat-x}
.xmas-hang .wire{--at:${nightWire}}
${LIGHT} .xmas-hang i{top:-2px}
${LIGHT} .xmas-hang .wire{--at:${dayWire}}
${LIGHT} .xmas-hang .lit{display:none}
@media (max-width:40rem){#appView:has(#smsView:not(.hidden)) .xmas-hang{display:none}}

/* The snow and the sign-in page's scene lie behind the page: without this they would be under its background */
body{isolation:isolate}
.xmas-fall{position:fixed;z-index:-1;inset:0;overflow:clip;contain:strict}
.xmas-fall i{position:absolute;inset:calc(var(--fall)*-1) 0 0;--fall:${FLURRY_HEIGHT}px;background:var(--at) 50% 0/480px ${FLURRY_HEIGHT}px}
.xmas-fall .far{--t:58s;--at:${flurry(11, 9, 1.9)}}
.xmas-fall .near{--t:37s;--at:${flurry(29, 6, 3.1)}}
${LIGHT} .xmas-fall i{--far:#fffc;--near:#fffffff2;--rim:oklch(60% .05 245/.2)}
${LIGHT} .xmas-fall .far{--fall:780px;--t:96s;background:${DAY_FAR};background-size:277px 260px,419px 390px,353px 390px}
${LIGHT} .xmas-fall .near{--fall:1020px;--t:62s;background:${DAY_NEAR};background-size:367px 340px,541px 510px,463px 510px}

.fs-header .fs-seg button.is-active::after{content:"";position:absolute;inset:auto .6rem 1px;height:2.5px;border-radius:2px;background:${stripes(4)};pointer-events:none}
@supports (mask-composite:exclude){.fs-header .fs-seg button.is-active::after{inset:0;height:auto;border-radius:inherit;padding:2px;mask:linear-gradient(#000 0 0) content-box exclude,linear-gradient(#000 0 0)}}

${NIGHT} .fs-card-title::before{width:8px;height:12px;border-radius:50%/42% 42% 58% 58%;border-top:2.5px solid oklch(52% .02 160);background:var(--bulb,${LIGHTS[0]});box-shadow:0 0 9px 1px var(--bulb,${LIGHTS[0]});transform:rotate(14deg)}
${bulbs(LIGHTS[1], "caCard", "trafficCard", "topologyCard")}${bulbs(LIGHTS[2], "identityCard", "healthCard")}${bulbs(LIGHTS[3], "networkCard", "neighborsCard")}
${LIGHT} .fs-card-title::before{width:.5625rem;height:.5625rem;border-radius:50%;transform:none;background:radial-gradient(circle at 34% 30%,oklch(80% .12 25),oklch(55% .21 26) 52%,oklch(44% .17 22));box-shadow:none}

${NIGHT} #reportNotice:not(.hidden){position:relative;border-color:oklch(74% .1 84/.6);background:var(--surface-solid)}
${NIGHT} #reportNotice>:not(.xmas,button){position:relative;z-index:1}
#reportNotice>button{z-index:1}
#reportNotice>.xmas-ribbon{position:absolute;inset:0;border-radius:inherit;overflow:hidden}
${LIGHT} .xmas-ribbon{display:none}
.xmas-ribbon::before{content:"";position:absolute;inset-block:0;right:20rem;width:7px;background:linear-gradient(90deg,#b3262a,#d63a35 30% 70%,#b3262a)}
.xmas-ribbon::after{content:"";position:absolute;right:calc(20rem - 17.5px);top:calc(50% - 12px);width:42px;height:26.5px;background:${bow} 0 0/100% 100%}
@media (max-width:48rem){.xmas-ribbon::before{inset-block:auto 11px;right:-26px;width:104px;height:7px;rotate:-42deg;background:linear-gradient(#b3262a,#d63a35 30% 70%,#b3262a)}.xmas-ribbon::after{right:9px;top:auto;bottom:8px;scale:.8}}
${LIGHT} #reportNotice{position:relative}
@media (min-width:64rem){${LIGHT} #reportNotice::after{content:"";position:absolute;right:15rem;bottom:.125rem;width:8rem;height:4.25rem;pointer-events:none;background:${sprig} center bottom/contain no-repeat}}

${NIGHT} .fs-empty:not([data-empty=alert])>.ico{display:none}
${NIGHT} .fs-empty:not([data-empty=alert])::before{content:"";width:44px;height:56px;margin-top:-26px;background:${snowman}}

${NIGHT} #appFooter{position:relative;padding-bottom:9.5rem}
.xmas-scene{position:absolute;inset:auto 0 0;width:100%;height:150px;--far:oklch(33% .035 200);--near:oklch(90% .015 220);--shade:oklch(74% .035 230);--tree:oklch(33% .06 162);--tree2:oklch(26% .045 168);--wall:oklch(38% .05 45);--sky:oklch(93% .03 95)}
${LIGHT} .xmas-scene{display:none}
.xmas-sled{position:absolute;top:.25rem;left:calc(50% + 4rem);width:5.75rem;display:none}
${LIGHT} #appFooter{position:relative}
${LIGHT} .xmas-sled{display:block;--ink:oklch(72% .05 160)}
#loginView .xmas-scene{z-index:-1}
${LIGHT} #appFooter::before{content:"";flex:0 0 100%;height:4rem;margin-bottom:.875rem;background:${pineLights} center bottom/auto 100% repeat-x,oklch(86% .03 160);-webkit-mask:${pines} center bottom/auto 100% repeat-x;mask:${pines} center bottom/auto 100% repeat-x}

${NIGHT} .fs-meter>span{background-image:repeating-linear-gradient(-55deg,#ffffff6b 0 4px,#fff0 4px 9px)}
${NIGHT} .fs-meter.is-gradient>span{background-image:repeating-linear-gradient(-55deg,#ffffff5c 0 4px,#fff0 4px 9px),linear-gradient(90deg,var(--q0),var(--q1) 25%,var(--q2) 50%,var(--q3) 72%,var(--q4));background-size:auto,var(--meter-full,100%) 100%}
${NIGHT} #operatorCard .fs-card-head [role=img] i{width:7px;border-radius:0;clip-path:polygon(50% 0,82% 38%,66% 38%,100% 80%,62% 80%,62% 100%,38% 100%,38% 80%,0 80%,34% 38%,18% 38%)}
${NIGHT} #operatorCard .fs-card-head [role=img] i[class*="/75"]{background:var(--color-primary)}
${NIGHT} .toggle::before{background-image:radial-gradient(circle at 36% 30%,#fff 16%,#d5e0ea 56%,#93a9bb)}
${NIGHT} .toggle:checked::before{background-image:radial-gradient(circle at 40% 34%,#fffbe8 12%,#ffd873 62%,#f2b33c);box-shadow:0 0 8px 1px #ffc94d99}
${NIGHT} .checkbox:checked::before{rotate:0deg;scale:1.3;clip-path:polygon(50% 2%,62% 36%,98% 37%,69% 58%,80% 93%,50% 72%,20% 93%,31% 58%,2% 37%,38% 36%)}
${NIGHT} .loading{mask-image:${crystal}}

.fs-mark,.xmas-mark{overflow:visible}
.xmas-mark .snow{fill:#fff;stroke:oklch(72% .04 235/.55);stroke-width:1}
.xmas-mark .star{fill:#ffc940;stroke:var(--color-base-100);stroke-width:2.4;paint-order:stroke}
.xmas-mark .card,${LIGHT} .xmas-mark :is(.cane,.snow,.star){display:none}
${LIGHT} .fs-header .xmas-mark .card{display:inline}
:root .fs-header .fs-mark:has(.fs-hat) :is(.star,.card){display:none}

@media (prefers-reduced-motion:no-preference){
@keyframes xmas-glow{0%,100%{opacity:1}50%{opacity:.25}}
@keyframes xmas-fall{to{translate:0 var(--fall)}}
@keyframes xmas-smoke{from{translate:0 0;opacity:.5}to{translate:7px -20px;opacity:0}}
@keyframes xmas-turn{to{rotate:360deg}}
.xmas-hang i.lit{animation:xmas-glow var(--t) var(--d) ease-in-out infinite}
.xmas-fall i{animation:xmas-fall var(--t) linear infinite}
.xmas-scene .smoke{animation:xmas-smoke 6s var(--d) ease-out infinite}
${NIGHT} .loading{animation:xmas-turn 4s linear infinite}
}
${CARD_STYLES}`;

const P = (fill: string, d: string, more: Record<string, string | number> = {}): SVGElement => svg("path", { fill, d, ...more });

/** Snow hills, firs and a cabin with its lamp lit. The middle 390 of 1440 units are what a phone shows. */
function scene(parked: SVGElement): SVGElement {
  const fir = (x: number, y: number, s: number, tone = "var(--tree)"): SVGElement =>
    svg(
      "g",
      { transform: `translate(${x} ${y}) scale(${s})` },
      P("var(--wall)", "M-2.5-6h5V2h-5z"),
      P(tone, "M0-62 11-42H6L16-25H9L21-5H-21L-9-25H-16L-6-42H-11Z"),
      P("var(--near)", "M0-62 7-49C3-51 2-46-1-48-3-49-5-48-7-49ZM-9-36C-4-38-2-33 2-36 5-38 8-34 11-36L16-25C11-28 9-23 4-26 0-28-3-23-8-26-11-27-13-25-16-25ZM-13-18C-6-20-3-14 2-17 7-20 11-15 14-17L21-5C15-9 11-3 5-7 0-9-5-3-10-7-14-9-17-5-21-5Z", { opacity: 0.92 })
    );
  const stars = [[96, 22], [210, 48], [330, 16], [455, 40], [590, 12], [668, 34], [842, 14], [905, 46], [1040, 20], [1130, 52], [1270, 18], [1385, 40]] as const;
  for (const [name, value] of [["x", 786], ["y", 8], ["width", 118], ["height", 33]] as const) parked.setAttribute(name, String(value));
  return svg(
    "svg",
    { class: "xmas xmas-scene", viewBox: "0 0 1440 150", preserveAspectRatio: "xMidYMax slice", "aria-hidden": "true" },
    ...stars.map(([cx, cy], i) => svg("circle", { cx, cy, r: 0.8 + (i % 3) * 0.4, fill: "var(--sky)" })),
    P("var(--sky)", "M560 14A15 15 0 1 0 575 37 12.5 12.5 0 0 1 560 14Z"),
    parked,
    P("var(--far)", "M0 108C150 66 270 74 400 96S640 118 760 88 1010 62 1160 92 1350 100 1440 84V150H0Z"),
    ...([[70, 106, 0.6], [118, 98, 0.8], [262, 90, 0.62], [462, 110, 0.6], [1052, 88, 0.62], [1096, 92, 0.8], [1330, 104, 0.62]] as const).map(([x, y, s]) => fir(x, y, s, "var(--tree2)")),
    P("var(--shade)", "M0 122C190 96 330 116 500 118S820 100 960 112 1260 132 1440 108V150H0Z"),
    svg(
      "g",
      { transform: "translate(748 114)" },
      P("var(--wall)", "M-25-26H25V4H-25Z"),
      P("var(--wall)", "M11-50h7v14h-7z"),
      ...[0, 2, 4].map((delay) => svg("circle", { class: "smoke", cx: 14.5, cy: -54, r: 3.4, fill: "var(--near)", opacity: 0.35, style: `--d:-${delay}s` })),
      P("var(--shade)", "M-33-22 0-49 33-22 29-18 0-41-29-18Z"),
      P("var(--near)", "M-34-23C-20-38-8-50 0-51S22-37 34-23C31-20 28-25 24-25S17-30 12-33 5-40 0-40-9-32-14-30-21-24-26-23-32-20-34-23Z"),
      P("#ffce6b", "M-18-16h12v11h-12zM6-16H17V-5H6Z"),
      P("var(--wall)", "M-12.6-16h1.2v11h-1.2zM-18-11h12v1.1h-12z"),
      P("#b5302c", "M8-14h7V4H8z")
    ),
    P("var(--near)", "M0 134C170 112 350 134 540 126S780 112 930 124 1230 142 1440 122V150H0Z"),
    ...([[596, 134, 0.98], [638, 130, 0.7], [836, 126, 0.86], [196, 134, 1], [238, 132, 0.68], [1204, 140, 1.05], [1250, 138, 0.72]] as const).map(([x, y, s]) => fir(x, y, s)),
    ...[[196, 72], [1204, 75], [596, 73]].map(([x, y]) => P("#ffc940", "M0-6 1.6-2 6-1.8 2.6 1 3.8 5.2 0 2.8-3.8 5.2-2.6 1-6-1.8-1.6-2Z", { transform: `translate(${x} ${y})` }))
  );
}

/** The night's mark: its tall arc as a candy cane, clipped by the arc itself as the page's symbol draws it, then snow and a star. The day's (`card`): snow resting on the arc and one sparkle. */
function dressMark(id: string): SVGElement {
  const arc = document.querySelector("#i-mark .fs-mark-main")?.getAttribute("d") ?? "";
  return svg(
    "svg",
    { class: "xmas xmas-mark", viewBox: "0 0 100 100", "aria-hidden": "true" },
    svg("clipPath", { id }, svg("path", { d: arc })),
    svg("path", { class: "cane", "clip-path": `url(#${id})`, d: "M-3 92 41 64M-3 66 45 44M6 32 52 45M29 6 58 40", fill: "none", stroke: "#fff", "stroke-width": 9.5 }),
    svg("path", { class: "cane", "clip-path": `url(#${id})`, d: arc, fill: "none", stroke: "var(--mark-red)", "stroke-width": 4 }),
    svg("path", { class: "snow", d: "M13.5 33C18 26 27 17 37 12.6C44.8 9.6 53.1 8.6 61.3 9.9C66 10.7 70.5 13 71 17.5C68.5 21 65 17.5 61 18C57 18.6 56 23 51.5 21.5C47.5 20 45.5 18 41.5 21C38 23.7 38 28.5 33.5 27.5C30 26.7 27.5 27 24.5 31.5C21.5 36 16 38 13.5 33ZM49.5 39.5C53 34.8 59.5 33.8 64 34C70 34.3 76 36.2 81 39.2C85 41.7 88.5 45 91 49C88 51 85 47.5 82 47.6C78 47.8 77.5 44.6 73 44C69 43.5 67 45.8 63 43.6C59 41.5 54 44.5 49.5 39.5Z" }),
    svg("path", { class: "star", transform: "translate(58 9) scale(.78) translate(-58 -9)", d: "M58-9.5 61.2-1.6 69.7-1 63.2 4.5 65.2 12.8 58 8.3 50.8 12.8 52.8 4.5 46.3-1 54.8-1.6Z" }),
    svg("path", { class: "card", fill: "#fbfdff", d: "M17.2 29.6C22.4 22.4 29.8 16.2 37.4 13.2C45 10.3 53.3 9.2 61.3 10.4C64.3 10.9 67.6 11.8 69.6 14C72 16.7 71.4 20.2 69.2 22.6C67.4 24.4 65.3 22.2 62.8 22.4C59.2 22.7 58 26.2 54.3 26.4C50.8 26.6 49.6 23.4 46.2 24.2C42.6 25 42.6 29.4 39 30C35.8 30.6 34.4 27.6 31.4 28.8C28.4 30 28.6 34 25.6 34.4C22.8 34.8 22 31.8 19.6 32.2C18 32.5 16.4 31.4 17.2 29.6Z" }),
    svg("path", { class: "card", fill: "#f1cf7c", d: "M83 6Q84.1 14.4 92 15.5Q84.1 16.6 83 25Q81.9 16.6 74 15.5Q81.9 14.4 83 6Z" })
  );
}

const plain = (className: string, ...children: Element[]): HTMLElement => h("div", { class: `xmas ${className}`, attrs: { "aria-hidden": "true" } }, ...children);

export interface Decorations {
  /** The snow behind the page, there or not there at all. */
  snowfall(on: boolean): void;
  remove(): void;
}

/** Put the decorations up. `parked` draws the sleigh that waits in the scene's sky. */
export function decorate(marks: Iterable<Element>, parked: () => SVGElement): Decorations {
  const added: Element[] = [];
  const put = (el: Element, where: Element | null, how: "append" | "after" | "prepend" = "append"): void => {
    if (!where) return;
    where[how](el);
    added.push(el);
  };
  const lit = BULBS.map((b, i) => h("i", { class: "lit", style: `--at:${lightOf(b)};--t:${[5.2, 6.7, 4.6, 7.4][i]}s;--d:-${i * 1.7}s` }));
  put(plain("xmas-hang", h("i", { class: "wire" }), ...lit), document.querySelector(".fs-header"), "after");
  put(plain("xmas-ribbon"), document.getElementById("reportNotice"), "prepend");
  for (const id of ["appFooter", "loginView"]) put(scene(parked()), document.getElementById(id));
  // By day there is no scene: the sleigh flies over the line of pines
  const sled = parked();
  sled.classList.add("xmas", "xmas-sled");
  sled.setAttribute("aria-hidden", "true");
  put(sled, document.getElementById("appFooter"));
  // An id each: a clip inside the hidden sign-in page would clip nothing in the header
  [...marks].forEach((mark, i) => put(dressMark(`xmas-cane-${i}`), mark));
  let falling: Element | null = null;
  const snowfall = (on: boolean): void => {
    if (on === (falling !== null)) return;
    falling?.remove();
    falling = null;
    if (!on) return;
    falling = plain("xmas-fall", h("i", { class: "far" }), h("i", { class: "near" }));
    document.body.append(falling);
  };
  return {
    snowfall,
    remove: () => {
      snowfall(false);
      for (const el of added) el.remove();
    },
  };
}
