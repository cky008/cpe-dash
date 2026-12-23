import { h, svg } from "./dom.ts";

/**
 * How 姜饼 Gingerbread (the day) and 炉边 Fireside (the night) dress the console: icing over the header's edge, one fine
 * piped line inside each card, a sweet before each title, biscuits round the usage rings, a small scene in the report
 * banner and one at the foot of the page. Readings keep their font, size and colour meaning; nothing takes a click or
 * a focus. One thing moves, the light of the fire, and it holds still with the person's switch or reduced motion.
 * A lazy chunk: the palettes and the header's colours are in web/styles.css.
 */

interface Batch {
  icing: string;
  shade: string;
  cookie: string;
  edge: string;
  light: string;
  berry: string;
  mint: string;
  pane: string;
  /** The iced middle of the usage ring. */
  middle: string;
}
const DAY: Batch = { icing: "#fffdf8", shade: "#7a451f", cookie: "#bd7f49", edge: "#935a2c", light: "#d59d68", berry: "#961f31", mint: "#5fb698", pane: "#ffe9b0", middle: "#fffaf0" };
const NIGHT: Batch = { icing: "#f7f1ec", shade: "#120807", cookie: "#7d4a35", edge: "#5a3226", light: "#96604a", berry: "#c23540", mint: "#7fd0b3", pane: "#ffc98a", middle: "#34201b" };

const picture = (width: number, height: number, body: string): string => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}' viewBox='0 0 ${width} ${height}'>${body}</svg>`)}")`;
const n = (value: number): string => String(Math.round(value * 10) / 10);
const at = (centre: number, radius: number, angle: number): string => `${n(centre + radius * Math.cos(angle))} ${n(centre + radius * Math.sin(angle))}`;
const TURN = 2 * Math.PI;
const path = (d: string, fill: string, more = ""): string => `<path d='${d}' fill='${fill}'${more}/>`;
const line = (d: string, stroke: string, width: number, more = ""): string => path(d, "none", ` stroke='${stroke}' stroke-width='${width}' stroke-linecap='round' stroke-linejoin='round'${more}`);
/** The same with square ends. */
const bar = (d: string, stroke: string, width: number, more = ""): string => path(d, "none", ` stroke='${stroke}' stroke-width='${width}'${more}`);
const dot = (x: number | string, y: number | string, r: number, fill: string): string => `<circle cx='${x}' cy='${y}' r='${r}' fill='${fill}'/>`;
const box = (x: number, y: number, width: number, height: number, rx: number, more: string): string => `<rect x='${x}' y='${y}' width='${width}' height='${height}' rx='${rx}'${more}/>`;
const group = (x: number, y: number, scale: number, body: string, turn = 0): string => `<g transform='translate(${x} ${y})rotate(${turn})scale(${scale})'>${body}</g>`;

/** The lower edge of icing that ran and set: calm runs with a drip here and there, `width` px of them. */
const RUNS = [46, 6, 22, 14, 16, 8, 58, 6, 18, 11, 70, 6, 24, 16, 18, 9, 52, 6, 20, 12, 64, 6, 16, 9, 26, 15, 80, 6, 20, 12];
const WIDTH = 550;
const EDGE = 6;
function drips(from = 0, width = WIDTH): string {
  let x = 0;
  let d = `M0 0V${EDGE}`;
  for (let i = from; x < width; i += 2) {
    const [run = 0, depth = 0] = RUNS.slice(i);
    if (depth > EDGE) d += `C${n(x + run * 0.3)} ${EDGE} ${n(x + run * 0.22)} ${depth} ${n(x + run / 2)} ${depth}S${n(x + run * 0.7)} ${EDGE} ${n(x + run)} ${EDGE}`;
    x += run;
    if (depth === EDGE) d += `H${n(x)}`;
  }
  return `${d}V0Z`;
}
/** The strip over the header's edge, seamless, with its gumdrops. */
function icing(p: Batch): string {
  const d = drips();
  const gumdrops = [24, 190, 356, 506].map((cx, i) => path(`M${cx - 5} ${EDGE + 4}a5 5.6 0 0 1 10 0q0 1.6-1.6 1.6h-6.8q-1.6 0-1.6-1.6z`, i % 2 ? p.mint : p.berry) + line(`M${cx - 2.6} ${EDGE + 1.6}q.5-1.8 2-2.3`, "#fff", 1.1, " stroke-opacity='.75'"));
  // A clear first row, placed off the top edge: at a fractional zoom an opaque one would show again as a line below
  return picture(WIDTH, 20, `<g transform='translate(0 1)'>${path(d, p.shade, " transform='translate(0 1.6)' fill-opacity='.32'")}${path(d, p.icing)}${gumdrops.join("")}</g>`);
}

function peppermint({ berry }: Batch): string {
  const blades = Array.from({ length: 6 }, (_, i) => {
    const a = (i / 6) * TURN;
    const b = a + TURN / 12;
    return `M20 20Q${at(20, 11, a - 0.55)} ${at(20, 19, a)}A19 19 0 0 1 ${at(20, 19, b)}Q${at(20, 11, b - 0.55)} 20 20Z`;
  });
  return picture(40, 40, dot(20, 20, 19, "#fff") + path(blades.join(""), berry) + line("M1.5 20a18.5 18.5 0 0 1 37 0a18.5 18.5 0 0 1-37 0", berry, 1, " stroke-opacity='.45'"));
}

const STAR = "M20 4l5 10.3 11.3 1.6-8.2 8 2 11.3L20 29.9 9.9 35.2l2-11.3-8.2-8L15 14.3z";
const star = (p: Batch): string => picture(40, 40, path(STAR, p.cookie, ` stroke='${p.cookie}' stroke-width='6' stroke-linejoin='round'`) + group(3.8, 3.6, 0.81, line(STAR, p.icing, 3.2)) + dot(20, 20, 3.2, p.berry));

/** The usage ring's biscuit, with an iced middle. */
function biscuit(p: Batch): string {
  const crumbs = Array.from({ length: 32 }, (_, i) => `M${at(50, 45.6, (i / 32) * TURN)}h0`).join("");
  const iced = Array.from({ length: 18 }, (_, i) => `A12 12 0 0 1 ${at(50, 33, ((i + 1) / 18) * TURN)}`).join("");
  return picture(100, 100, line(crumbs, p.edge, 7.8) + dot(50, 50, 46.2, p.cookie) + path(`M83 50${iced}z`, p.middle));
}

const man = (p: Batch, x: number, y: number, scale: number, turn: number): string =>
  group(x, y, scale, line("M0-31V-22M-15-25 0-27 15-25M-8-6 0-22 8-6", p.cookie, 11) + dot(0, -43, 10.5, p.cookie) + line("M-4-40q4 4 8 0M-17-29.5l3 8M17-29.5l-3 8M-12-7.5l7 4M12-7.5l-7 4", p.icing, 1.7) + line("M-3.5-45h0M3.5-45h0", p.icing, 3) + path("M0-33.5l-5-2.5v5zl5-2.5v5z", p.berry) + dot(0, -26, 1.7, p.mint) + dot(0, -19.5, 1.7, p.berry), turn);
const cane = (p: Batch, x: number, y: number, scale: number): string => {
  const hook = "V-40a9 9 0 0 1 18 0v4";
  return group(x, y, scale, line(`M0 0${hook}`, p.icing, 7) + bar(`M0-2${hook}`, p.berry, 7, " stroke-dasharray='4.5 5.5'"));
};
const canes = (p: Batch, x: number, y: number, scale: number): string => cane(p, x, y, scale) + `<g transform='matrix(-1 0 0 1 ${2 * x} 0)'>${cane(p, x, y, scale)}</g>`;
const tree = (p: Batch, x: number, y: number, scale: number): string =>
  group(x, y, scale, path("M-4 0V-8H4V0z", p.edge) + path("M0-62 9-46H5L15-29H9L21-8q-21 6-42 0L-9-29H-15L-5-46H-9z", p.mint) + line("M-7-46q7 5 14 0M-12-29q12 7 24 0M-18-9q18 7 36 0", p.icing, 2.4) + dot(-3, -37, 1.8, p.berry) + line("M5-19h0M-7-17h0", p.icing, 3.6));
/** Sweets on its roof: b berry, m mint, i icing. */
function house(p: Batch, x: number, y: number, width: number, height: number, roof: number, sweets: string): string {
  const o = width / 2 + 9;
  const eave = `M${-o} ${-height}${[7, 11, 7, 11, 7].map((drop) => `q${n(o / 5)} ${drop} ${n(o / 2.5)} 0`).join("")}`;
  const tiles = [0.35, 0.68].map((f) => `M${n(-o * f)} ${n(-height - roof * (1 - f))}q${n(o * f)} 7 ${n(o * 2 * f)} 0`).join("");
  const pane = (cx: number): string => box(cx - 7, -height / 2 - 10, 14, 15, 3, ` fill='${p.pane}' stroke='${p.icing}' stroke-width='2.2'`) + line(`M${cx} ${-height / 2 - 10}v15M${cx - 7} ${-height / 2 - 2.5}h14`, p.icing, 1.5);
  const chimney = `M${n(width * 0.2)} ${n(-height - roof * 0.62)}`;
  const colors: Readonly<Record<string, string>> = { b: p.berry, m: p.mint };
  const drops = [...sweets].map((sweet, i) => {
    const t = ((i + 1) / (sweets.length + 1)) * 2 - 1;
    return dot(n(o * t), n(-height - roof * (1 - Math.abs(t)) - 3), 3.6, colors[sweet] ?? p.icing);
  });
  return group(
    x,
    y,
    1,
    path(`${chimney}v-20h11v32z`, p.edge) + path(`${chimney}m-2-18q-1-6 7.5-6t7.5 6q-3.5 4-7.5 0t-7.5 0`, p.icing) + box(-width / 2, -height, width, height, 2, ` fill='${p.cookie}'`) +
      path("M-9 0V-19a9 9 0 0 1 18 0V0z", p.edge, ` stroke='${p.icing}' stroke-width='2'`) + dot(4.5, -10, 1.5, p.icing) + pane(-width / 2 + 14) + pane(width / 2 - 14) +
      path(`M0 ${-height - roof}L${o} ${-height}H${-o}z`, p.edge, ` stroke='${p.edge}' stroke-width='5' stroke-linejoin='round'`) + line(tiles, p.icing, 1.8, " stroke-opacity='.85'") +
      path(eave, p.icing, ` stroke='${p.icing}' stroke-width='3' stroke-linejoin='round'`) + line(`M${-o} ${-height}L0 ${-height - roof}L${o} ${-height}`, p.icing, 4.5) + drops.join("")
  );
}

/** For the middle of the report banner. */
const treats = (p: Batch): string => picture(340, 84, house(p, 60, 82, 70, 26, 32, "bmi") + man(p, 132, 82, 0.98, -5) + tree(p, 186, 82, 0.95) + man(p, 236, 82, 0.76, 6) + canes(p, 282, 82, 1.15));

/** The day's foot of the page: a village on an icing ground, seamless every 1200 px. */
const village = (p: Batch): string =>
  picture(
    1200,
    132,
    house(p, 128, 119, 84, 38, 40, "bmiib") + house(p, 404, 119, 70, 30, 34, "ibm") + house(p, 676, 119, 96, 44, 46, "mbibm") + house(p, 948, 119, 72, 34, 36, "bib") +
      ([[46, 0.95], [322, 0.7], [580, 1.15], [764, 0.62], [1024, 0.85], [1160, 0.6]] as const).map(([x, scale]) => tree(p, x, 118, scale)).join("") +
      ([[214, 0.82, -4], [480, 0.6, 5], [514, 0.74, -3], [812, 0.88, 4], [1076, 0.7, -5], [1110, 0.58, 4]] as const).map(([x, scale, turn]) => man(p, x, 118, scale, turn)).join("") +
      canes(p, 262, 118, 1) + cane(p, 868, 118, 0.9) + path(`M0 117${"q75-6 150 0t150 0".repeat(4)}V126${"q-37 5-75 0t-75 0".repeat(8)}z`, p.icing)
  );

/** The night's: a hearth with stockings and a mug, a window on the snow, the tree and its presents. */
function hearth(p: Batch): string {
  let bricks = "";
  for (let row = 0; row < 7; row++) {
    for (let x = 230 + (row % 2) * 10; x < 490; x += 20) {
      const left = Math.max(250, x);
      const width = Math.min(490, x + 18) - left;
      if (width > 2) bricks += box(left, 58 + row * 12, width, 10, 2.5, "");
    }
  }
  const flame = (color: string, x: number, height: number, w: number): string => path(`M${x} ${-height}q${n(w * 0.9)} ${n(height * 0.45)} ${n(w * 0.8)} ${n(height * 0.72)}t${n(-w * 0.8)} ${n(height * 0.28)}t${n(-w * 0.8)} ${n(-height * 0.28)}t${n(w * 0.8)} ${n(-height * 0.72)}z`, color);
  const flames = ([["#c8391f", 0, 58, 30], ["#c8391f", -20, 38, 18], ["#c8391f", 21, 42, 18], ["#f07a35", 1, 42, 20], ["#f07a35", -17, 25, 11], ["#f07a35", 19, 28, 11], ["#ffdf9a", 1, 24, 10]] as const).map(([color, x, height, w]) => flame(color, x, height, w)).join("");
  const log = (turn: number): string => box(-34, -8, 68, 9, 4.5, ` fill='#8a4a2c' transform='rotate(${turn})'`);
  const stocking = (x: number, color: string, turn: number): string => group(x, 53, 1, path("M-7 0V24q0 4-6 7t-3 8q3 4 9 2l10-5q5-3 5-9V0z", color) + box(-9.5, -3, 19, 9, 4, ` fill='${p.icing}'`) + line("M-7 13h15M-7 19h15", p.icing, 1.6, " stroke-dasharray='.1 3.6'"), turn);
  const bow = (x: number, y: number): string => `M${x} ${y}q-13-13-13-3zm0 0q13-13 13-3z`;
  return picture(
    760,
    150,
    box(246, 54, 248, 90, 4, " fill='#3a211b'") + `<g fill='${p.edge}'>${bricks}</g>` + path("M306 144V104a64 44 0 0 1 128 0V142", "#1b0b08", ` stroke='${p.icing}' stroke-width='4' stroke-dasharray='.1 8' stroke-linecap='round'`) +
      group(370, 138, 1, log(-6) + log(6) + flames) + box(222, 44, 296, 12, 4, ` fill='${p.light}'`) +
      path(drips(2, 298), p.icing, " transform='translate(221 42.5)'") +
      stocking(276, p.berry, 4) + stocking(464, p.mint, -4) + man(p, 250, 44, 0.62, -6) + man(p, 280, 44, 0.5, 5) + tree(p, 492, 44, 0.62) +
      group(436, 43, 1, line("M12-17q11-1 10 7t-12 6", p.berry, 4) + path("M-14-22H14V-7q0 7-7 7H-7q-7 0-7-7z", p.berry) + `<ellipse cy='-22' rx='14' ry='3.6' fill='#4a2519'/>` + path("M-8-26h8v6h-8zM1-25.5h7v5.5h-7z", p.icing) + line("M-14-12h28", p.icing, 2.2, " stroke-dasharray='.1 4.6'")) +
      group(120, 0, 1, box(-46, 8, 92, 84, 7, ` fill='#1d2740' stroke='${p.cookie}' stroke-width='7'`) + dot(22, 28, 8, "#e9e6f2") + path("M-42 88V74q14-9 30-3t30-4 24 4v17z", "#dfe3f0") + path("M-22 70l8-20 8 20zM8 71l6-15 6 15z", "#35506a") + line("M-30 24h0M-14 36h0M4 20h0M-8 16h0M30 48h0M-32 48h0M12 44h0M34 16h0", "#fff", 2.8) + bar("M0 10v80M-44 50h88", p.cookie, 4.5) + path(drips(18, 100), p.icing, " transform='translate(-50 91)'")) +
      tree(p, 622, 144, 1.75) + box(546, 118, 40, 26, 3, ` fill='${p.cookie}'`) + bar("M566 118v26M546 131h40", p.icing, 4) + path(bow(566, 118), p.berry) +
      box(661, 110, 30, 34, 3, ` fill='${p.berry}'`) + bar("M676 110v34", p.icing, 4) + path(bow(676, 110), p.icing) + cane(p, 52, 144, 0.9) + line("M0 146H760", p.cookie, 5)
  );
}

const art = (p: Batch): string => `--cookie:${p.cookie};--edge:${p.edge};--head:${icing(p)};--mint-sweet:${peppermint(p)};--star-sweet:${star(p)};--treats:${treats(p)};--biscuit:${biscuit(p)};`;
const NIGHTLY = ":root:not([data-scheme=light])";
const QUALITIES = [0, 1, 2, 3, 4] as const;
const USAGE = { primary: "var(--used)", warning: "var(--color-warning)", error: "var(--color-error)" } as const;
const tint = (share: number): string => `color-mix(in oklab,var(--cookie) ${share}%,var(--surface-solid))`;

const styles = (): string => `
:root{${art(DAY)}--scene:${village(DAY)};--piping:color-mix(in oklab,var(--cookie) 34%,#0000);--used:#2f8f70;--icing-star:#fffaf0}
${NIGHTLY}{${art(NIGHT)}--scene:${hearth(NIGHT)};--piping:rgb(247 232 220/.17);--used:#5cbd9b;--icing-star:#dba066}
@keyframes sweet-in{from{opacity:0}}
.sweet-defs{position:absolute;width:0;height:0}

.fs-header::after{content:"";position:absolute;inset:calc(100% - 4px) 0 auto;height:19px;background:var(--head) 0 -1px repeat-x;pointer-events:none;animation:sweet-in .9s backwards}
.fs-mark,.sweet-star{overflow:visible}
.sweet-star{fill:var(--icing-star);stroke:var(--icing-star);stroke-width:3;stroke-linejoin:round;pointer-events:none}

.fs-card{border-radius:.875rem}
:is(#dashboardView,#loginView) .fs-card::before{content:"";position:absolute;inset:4px;border:1.5px solid var(--piping);border-radius:.625rem;pointer-events:none}
.fs-card-title::before{border-radius:0;background:var(--mint-sweet) center/contain no-repeat;box-shadow:none;transform:translateX(1.5px) scale(1.65)}
:is(#rfCard,#caCard,#chartsCard) .fs-card-title::before{background-image:var(--star-sweet);transform:translateX(1.5px) scale(1.85)}

.fs-gauge .track{stroke:${tint(26)}}
${QUALITIES.map((q) => `.fs-gauge .value.q-${q}{stroke:url(#sweet-q${q}) currentColor}`).join("")}
#trafficCard .fs-gauge{background:var(--biscuit) center/contain no-repeat}
#trafficCard .fs-gauge .track{stroke:var(--edge)}
${Object.keys(USAGE).map((level) => `#trafficCard .value.text-${level}{stroke:url(#sweet-${level}) currentColor}`).join("")}

:is(.fs-meter,.fs-table th,.bubble-in,.avatar-ph:not(.is-accent)){background:${tint(22)}}
.avatar-ph:not(.is-accent){color:var(--color-base-content)}
.fs-ca-chip:not([data-rat=NR]){background:${tint(13)}}
.fs-chart .grid-line{stroke:color-mix(in oklab,var(--cookie) 48%,#0000);stroke-width:1.5;stroke-linecap:round;stroke-dasharray:.1 6}
.btn-primary:not(.btn-xs,.btn-circle,.join-item){box-shadow:inset 0 0 0 2px var(--color-primary),inset 0 0 0 3px color-mix(in oklab,var(--color-primary-content) 38%,#0000)}
.toggle:checked:not(.toggle-warning){background-color:var(--input-color);border-color:var(--input-color)}
.toggle:checked:not(.toggle-warning)::before{background:var(--mint-sweet) center/cover no-repeat;border-radius:50%}

#reportNotice:not(.hidden){background:${tint(20)};border-color:var(--piping)}
@media (min-width:64rem){#reportNotice:not(.hidden){background:var(--treats) right 12rem bottom/auto 84px no-repeat,${tint(20)}}}

#appFooter{position:relative;color:color-mix(in oklab,var(--color-base-content) 74%,#0000)}
#appFooter::before{content:"";flex:0 0 100%;height:132px;margin-bottom:.5rem;background:var(--scene) center bottom repeat-x;pointer-events:none;animation:sweet-in .9s backwards}
${NIGHTLY} #appFooter::before{height:150px;background-repeat:no-repeat}
.sweet-fire{display:none;position:absolute;left:50%;top:60px;width:260px;height:116px;margin-left:-140px;background:radial-gradient(closest-side,oklch(72% .16 48/.5),#0000);mix-blend-mode:screen;pointer-events:none}
${NIGHTLY} .sweet-fire{display:block}
#appView:has(>#smsView:not(.hidden)) #appFooter::before,${NIGHTLY} #appView:has(>#smsView:not(.hidden)) .sweet-fire{display:none}
@media (max-width:639px){
:root #appFooter::before{height:64px;background-size:auto 64px}
.sweet-fire{top:40px;width:120px;height:54px;margin-left:-64px}
.fs-header::after{top:calc(100% - 3px);height:13px;background-size:auto 14px}
}
@media (prefers-reduced-motion:no-preference){
@keyframes sweet-glow{0%,100%{opacity:.7}30%{opacity:1}45%{opacity:.8}70%{opacity:.95}}
.sweet-fire:not(.is-still){animation:sweet-glow 5s ease-in-out infinite}
}
@media (forced-colors:active){:is(.fs-card,#appFooter)::before,.fs-header::after,.sweet-fire{display:none}}
`;

/**
 * Paints for the arcs the rings draw already, over the ring's whole square: beads of piping on a gauge, peppermint
 * stripes on a usage ring. The arc shows its own stretch, so it follows the reading by itself.
 */
function paints(): SVGElement {
  const paint = (id: string, fill: string, ...sweets: SVGElement[]): SVGElement =>
    svg("pattern", { id: `sweet-${id}`, width: 100, height: 100, patternUnits: "userSpaceOnUse" }, svg("rect", { width: 100, height: 100, style: `fill:${fill}` }), ...sweets);
  const beads = (): SVGElement => svg("circle", { cx: 50, cy: 50, r: 42, fill: "none", stroke: "#fff", "stroke-opacity": 0.7, "stroke-width": 1.9, "stroke-linecap": "round", "stroke-dasharray": `0 ${(42 * TURN) / 33}` });
  const stripes = Array.from({ length: 20 }, (_, i) => {
    const a = (0.004 + i / 20) * TURN;
    return `M${at(50, 35, a)}L${at(50, 45, a + 0.024 * TURN)} ${at(50, 45, a + 0.045 * TURN)} ${at(50, 35, a + 0.021 * TURN)}Z`;
  }).join("");
  return svg(
    "svg",
    { class: "sweet-defs", "aria-hidden": "true" },
    ...QUALITIES.map((q) => paint(`q${q}`, `var(--q${q})`, beads())),
    ...Object.entries(USAGE).map(([level, fill]) => paint(level, fill, svg("path", { d: stripes, fill: "#fff", "fill-opacity": 0.85 })))
  );
}

/** The person's switch, as the page says it (`season.ts` writes it before the decoration goes up). */
function motionWanted(): boolean {
  return document.documentElement.dataset["festiveMotion"] !== "off";
}

/** Put the decoration up; the function it returns takes all of it away. */
export function wearGingerbread(): () => void {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(styles());
  document.adoptedStyleSheets.push(sheet);
  const fire = h("i", { class: "sweet-fire", attrs: { "aria-hidden": "true" } });
  const defs = paints();
  document.body.append(defs);
  document.getElementById("appFooter")?.append(fire);
  const added: Element[] = [defs, fire];
  for (const mark of document.querySelectorAll(".fs-header .fs-mark, #loginView .fs-mark")) {
    const topper = svg("svg", { class: "sweet-star", viewBox: "0 0 100 100", "aria-hidden": "true" }, svg("path", { d: STAR, transform: "translate(41 -13.4) scale(1.1)" }));
    mark.append(topper);
    added.push(topper);
  }
  const settle = (): void => void fire.classList.toggle("is-still", !motionWanted());
  settle();
  const watch = new MutationObserver(settle);
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-festive-motion"] });
  return () => {
    watch.disconnect();
    for (const el of added) el.remove();
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet);
  };
}
