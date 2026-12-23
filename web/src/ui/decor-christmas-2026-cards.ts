/**
 * What stands on the cards of 冬青 Holly and 雪笺 Snow Letter: a little snow on each card's upper edge and one small
 * Christmas thing per card, each in a different place. Part of the edition's lazy chunk; decor-christmas-2026.ts adds
 * this to its sheet. A card's own `::before` is the snow that gathers on a page left alone, so these use `::after`.
 */

/*
 * One 32-unit grid and one palette for every thing: flat shapes, one shade at the right or below, one highlight.
 * Snow-white parts carry a thin cool rim, so one set of pictures reads on the day's white cards and on the night's dark ones.
 */
const RED = "#d9443f";
const RED_DARK = "#b5302f";
const GREEN = "#33906a";
const GREEN_DARK = "#25705a";
const GREEN_LIGHT = "#5bb38b";
const SNOW = "#edf4f8";
const SNOW_DARK = "#b9ccd9";
const GOLD = "#ecc062";
const GOLD_DARK = "#cf9a3c";
const WOOD = "#b9794a";
const INK = "#2b3a42";
const RIM = `stroke='#9fb6c7' stroke-width='.7'`;

/** Only what a data address inside double quotes has to escape: about a third shorter than encodeURIComponent. */
const picture = (width: number, height: number, body: string): string =>
  `url("data:image/svg+xml,${`<svg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}' viewBox='0 0 ${width} ${height}'>${body}</svg>`.replaceAll("#", "%23").replaceAll("<", "%3C").replaceAll(">", "%3E")}")`;
const n = (value: number): string => String(Math.round(value * 10) / 10);
const fill = (color: string, d: string, more = ""): string => `<path fill='${color}' d='${d}' ${more}/>`;
const line = (color: string, width: number, d: string, more = ""): string => `<path fill='none' stroke='${color}' stroke-width='${width}' stroke-linecap='round' stroke-linejoin='round' d='${d}' ${more}/>`;
const dot = (color: string, x: number, y: number, r: number, more = ""): string => `<circle fill='${color}' cx='${n(x)}' cy='${n(y)}' r='${r}' ${more}/>`;
const bar = (color: string, x: number, y: number, width: number, height: number, r: number, more = ""): string => `<rect fill='${color}' x='${x}' y='${y}' width='${width}' height='${height}' rx='${r}' ${more}/>`;
const shine = (d: string): string => line("#fff", 1.7, d, "opacity='.5'");
const bow = (x: number, y: number, size: number, color: string, dark: string): string =>
  `<g transform='translate(${x} ${y}) scale(${size})'>${fill(dark, "M-.6 .5-4.6 5.6-1.8 5.4 0 1.6 1.8 5.4 4.6 5.6 .6 .5Z")}${fill(color, "M0 0C-2.2-3.6-7.2-4.4-7.4-.4-7.5 3.4-2.6 2.8 0 0 2.6 2.8 7.5 3.4 7.4-.4 7.2-4.4 2.2-3.6 0 0Z")}${dot(dark, 0, 0, 1.7)}</g>`;
const clipped = (shape: string, body: string): string => `<clipPath id='a'>${shape}</clipPath><g clip-path='url(#a)'>${body}</g>`;

/** One holly leaf along the x axis: spines joined by hollow curves. */
const LEAF = "M0 0Q2.2-.7 4.3-5.5 7.5-3.5 10.8-6.4 13.9-3.3 17-5.1 19.2-.6 21.5 0 19.2 .6 17 5.1 13.9 3.3 10.8 6.4 7.5 3.5 4.3 5.5 2.2 .7 0 0Z";
const leaf = (color: string, place: string): string => `<g transform='${place}'>${fill(color, LEAF)}${line(GREEN_LIGHT, 1.1, "M3 0H17.4")}</g>`;

/** A star's outline and the darker half of each point. */
const star = ((): string => {
  const at = (i: number): string => {
    const angle = (i * Math.PI) / 5 - Math.PI / 2;
    const r = i % 2 === 1 ? 6.1 : 12.4;
    return `${n(16 + r * Math.cos(angle))} ${n(16.8 + r * Math.sin(angle))}`;
  };
  const points = Array.from({ length: 10 }, (_, i) => at(i));
  const shade = [1, 3, 5, 7, 9].map((i) => `M16 16.8 ${at(i - 1)} ${at(i)}Z`).join("");
  return `<g transform='rotate(14 16 16)'>${fill(GOLD, `M${points.join(" ")}Z`, `stroke='${GOLD}' stroke-width='3' stroke-linejoin='round'`)}${fill(GOLD_DARK, shade, "opacity='.5'")}</g>`;
})();

const tier = (color: string, top: number, half: number, height: number): string => fill(color, `M16 ${top}L${n(16 + half)} ${n(top + height)}H${n(16 - half)}Z`, `stroke='${color}' stroke-width='2.6' stroke-linejoin='round'`);
const CANE = "M21.4 28.4V11.4A5.9 5.9 0 0 0 9.6 11.4V13.6";

const THINGS = {
  gift: `${bar(GREEN, 5, 14, 22, 16, 2.6)}${fill(GREEN_DARK, "M18 15H27V27.4A2.6 2.6 0 0 1 24.4 30H18Z")}${bar(GREEN_LIGHT, 3.4, 10, 25.2, 6.4, 2.2)}${fill(SNOW, "M13.8 10h4.4v20h-4.4z")}${fill(SNOW_DARK, "M13.8 16.4h4.4v1.5h-4.4z")}${bow(16, 7.4, 1.12, RED, RED_DARK)}${shine("M7.6 20V25")}`,
  bell: `${line(GOLD_DARK, 1.4, "M16 0V6")}${dot(GOLD_DARK, 16, 27.6, 2.7)}${fill(GOLD, "M16 7C10.6 7 9.2 11.4 8.9 16 8.7 19.6 7.8 21.4 6 23.4H26C24.2 21.4 23.3 19.6 23.1 16 22.8 11.4 21.4 7 16 7Z")}${fill(GOLD_DARK, "M18.4 7.3C21.8 8.4 22.8 12 23.1 16 23.3 19.6 24.2 21.4 26 23.4H19.6C20.6 18 20.4 11 18.4 7.3Z", "opacity='.55'")}${bar(GOLD, 4.6, 22, 22.8, 4.4, 2.2)}${bow(16, 7, 0.86, RED, RED_DARK)}${shine("M12 15.4C11.8 17.4 11.6 18.4 11 19.6")}`,
  snowman: `${line(WOOD, 1.6, "M9.4 20.4 4 16.6M22.6 20.4 28 16.6")}${dot(SNOW, 16, 23, 8.4, RIM)}${fill(SNOW_DARK, "M20.6 16A8.4 8.4 0 1 1 9 27.6C15.6 28.6 21 23.6 20.6 16Z", "opacity='.75'")}${dot(SNOW, 16, 11.6, 5.9, RIM)}${fill(RED, "M10.2 8.6C10.4 3.9 13 2.6 16 2.6S21.6 3.9 21.8 8.6Z")}${bar(RED_DARK, 8.9, 7.2, 14.2, 3, 1.5)}${dot(SNOW, 16, 2.4, 1.7, RIM)}${line(GREEN, 2.6, "M11.6 16.4C14 17.9 18 17.9 20.4 16.4M19.2 17.2 20.4 21.4")}${dot(INK, 13.9, 12.2, 0.95)}${dot(INK, 18.1, 12.2, 0.95)}${fill(GOLD_DARK, "M15.4 13.2 19.6 14.4 15.4 15Z")}${dot(INK, 15.4, 22, 1)}${dot(INK, 15.4, 25.8, 1)}`,
  holly: `${leaf(GREEN, "translate(9.4 8.2) rotate(6)")}${leaf(GREEN_DARK, "translate(8.2 9.4) rotate(84)")}${dot(RED_DARK, 11.6, 11.8, 3.5)}${dot(RED, 6.2, 9.8, 3.5)}${dot(RED, 10.4, 5.8, 3.5)}${dot("#f6b5ae", 5.2, 8.7, 0.95)}${dot("#f6b5ae", 9.4, 4.7, 0.95)}`,
  star,
  gingerbread: `${line(WOOD, 6.2, "M6.6 15.8H25.4M14.4 20 10.8 27M17.6 20 21.2 27")}${bar(WOOD, 10.8, 12.6, 10.4, 11, 3)}${dot(WOOD, 16, 8, 6.4)}${line(SNOW, 1.5, "M7 13.9V17.7M25 13.9V17.7M9.2 25.2 12.8 27M22.8 25.2 19.2 27")}${dot(INK, 13.7, 7.2, 1)}${dot(INK, 18.3, 7.2, 1)}${line(SNOW, 1.3, "M13.4 9.8C14.6 11.5 17.4 11.5 18.6 9.8")}${dot(RED, 16, 16.4, 1.3)}${dot(RED, 16, 20.6, 1.3)}`,
  stocking: `${line(RED_DARK, 1.4, "M20 5C20 1.4 23.4 1.2 23.4 3.8")}${clipped("<path d='M9.6 7H20.6V16.6C20.6 18.4 21.8 19.2 23.6 19.9 29.6 22 29 30 22.6 30H15.4C11.6 30 9.6 27.8 9.6 24.4Z'/>", `${fill(RED, "M0 0H32V32H0Z")}${dot(GREEN, 9.4, 27.6, 6)}${dot(GREEN, 28.6, 25.6, 6)}`)}${bar(SNOW, 7.8, 3.6, 14.6, 6.2, 2.6, RIM)}${shine("M12.6 14V18")}`,
  mug: `${line(RED_DARK, 2.8, "M22 16.4H24C28.6 16.4 28.6 24.4 24 24.4H22")}${fill(RED, "M5.4 13H23.4V25A5 5 0 0 1 18.4 30H10.4A5 5 0 0 1 5.4 25Z")}${fill(SNOW, "M4.4 13.6C4 10.8 6.6 9.6 8.4 10.4 9.2 7.8 13 7.4 14.4 9.4 16.4 7.6 19.6 8.4 20 10.4 22.4 9.6 24.8 11 24.4 13.6 24.2 15.2 21.8 15.4 21 14.2 20.4 16.8 17.4 16.8 16.6 14.6 15.6 16 13.2 16 12.4 14.6 11.6 17.4 8.4 17 8 14.4 7 15.4 4.6 15.2 4.4 13.6Z", RIM)}${line(SNOW_DARK, 1.5, "M11 5.6C9.8 4.2 12.2 3 11 1.4M17 5.6C15.8 4.2 18.2 3 17 1.4")}${shine("M9 20V24")}`,
  bauble: `${line(GOLD_DARK, 1.4, "M16 0V6")}${clipped("<circle cx='16' cy='19.6' r='10.4'/>", `${fill(RED, "M0 0H32V32H0Z")}${line(SNOW, 4.4, "M4 19.4Q16 25 28 19.4")}${fill(RED_DARK, "M21.6 9A12 12 0 0 1 12 31L30 32V9Z", "opacity='.45'")}`)}${bar(GOLD, 13, 6, 6, 4.2, 1.3)}${shine("M9.6 16.4C10.2 14.4 11.4 13.2 13 12.6")}`,
  tree: `${bar("#8d5735", 13.8, 25, 4.4, 6, 1.2)}${tier(GREEN_DARK, 15.4, 10.4, 9.4)}${tier(GREEN, 10.4, 8.2, 8)}${tier(GREEN_LIGHT, 5.4, 5.6, 6.6)}${fill(GOLD, "M16 .4 17.3 2.8 19.9 3.2 18 5.1 18.4 7.7 16 6.5 13.6 7.7 14 5.1 12.1 3.2 14.7 2.8Z")}${dot(RED, 12.6, 16.4, 1.3)}${dot(SNOW, 19.6, 15.6, 1.3)}${dot(RED, 20.6, 22.8, 1.3)}${dot(SNOW, 14.4, 22.2, 1.3)}`,
  cane: `<g transform='rotate(12 16 16)'>${line("#9fb6c7", 6.6, CANE)}${line(SNOW, 5.4, CANE)}<mask id='a'>${line("#fff", 5.4, CANE)}</mask><path mask='url(#a)' stroke='${RED}' stroke-width='3' d='${Array.from({ length: 9 }, (_, i) => `M4 ${n(i * 6.4 - 1)} 30 ${n(i * 6.4 - 14)}`).join("")}'/>${bow(21.4, 18.6, 0.78, GREEN, GREEN_DARK)}</g>`,
  wreath: `${Array.from({ length: 14 }, (_, i) => dot(i % 2 === 1 ? GREEN : GREEN_DARK, 16 + 9.6 * Math.cos((i * Math.PI) / 7), 15 + 9.6 * Math.sin((i * Math.PI) / 7), 3.5)).join("")}${dot(RED, 6.6, 13, 1.5)}${dot(RED, 11.4, 6.6, 1.5)}${dot(RED, 21.4, 7, 1.5)}${dot(RED, 25.4, 14, 1.5)}${bow(16, 24, 1.05, RED, RED_DARK)}`,
} as const satisfies Readonly<Record<string, string>>;
type Thing = keyof typeof THINGS;

/** Four low drifts, each thinning out to nothing at both ends. The card's edge is 9 px down, and the shade under the snow is part of the picture. */
const drift = (width: number, d: string): string =>
  picture(width, 14, `<linearGradient id='g' x2='0' y2='1'><stop offset='.35' stop-color='#f8fbfd'/><stop offset='1' stop-color='#bed0dd'/></linearGradient>${fill("#2f5270", d, "transform='translate(0 1)' opacity='.28'")}${fill("url(#g)", d)}`);
const DRIFTS = {
  a: [104, "M0 9.4C5 9.2 8 8.4 12 6.6 18 3.8 28 2.6 37 3.4 43 3.9 47 5.4 52 5.6 58 5.8 62 4.6 69 4.8 80 5.2 86 9 104 9.4 92 10 84 10.6 72 10.6 60 10.6 56 10 48 10.8 40 11.8 28 11.9 20 11 13 10.2 8 9.7 0 9.4Z"],
  b: [76, "M0 9.4C6 9 10 6.6 17 5.6 23 4.8 26 5.4 31 4.4 38 2.8 49 2.2 57 4.4 65 6.6 67 9.2 76 9.4 68 9.8 64 11 55 11.4 46 11.8 38 10.8 30 10.8 18 10.8 10 9.8 0 9.4Z"],
  c: [128, "M0 9.4C9 9.2 14 6.8 24 6 32 5.4 38 6.4 45 6 53 5.4 57 3.4 68 2.8 80 2.2 90 3.6 97 5.6 107 8.4 114 9.2 128 9.4 116 9.8 108 10.4 98 11 86 11.8 74 11.8 62 11 50 10.4 42 10.8 34 10.8 20 10.8 12 9.8 0 9.4Z"],
  d: [62, "M0 9.4C6 9.2 9 7.4 14 5.4 22 2.4 35 2.2 43 4.6 51 7 53 9.2 62 9.4 54 9.8 50 11 42 11.4 32 12 20 11.6 14 10.8 8 10 5 9.6 0 9.4Z"],
} as const satisfies Readonly<Record<string, readonly [number, string]>>;
type Drift = keyof typeof DRIFTS;

/*
 * The box behind both layers is the card itself and a margin round it: 28 px above, 12 px at the sides, 20 px below.
 * Places are written as distances from the card's own edges.
 */
type Side = "left" | "right";
const thing = (name: Thing, size: number, side: Side, x: number | string, edge: "top" | "bottom", y: number): string =>
  `--it:var(--x-${name});--it-size:${size}px;--it-at:${side} ${typeof x === "number" ? `${x + 12}px` : x} ${edge} ${y + (edge === "top" ? 28 : 20)}px`;
const snow = (name: Drift, side: Side, x: number | string): string => `--cap:var(--x-${name});--cap-at:${side} ${typeof x === "number" ? `${x + 12}px` : x} top 18px`;
const on = (id: string, ...rules: string[]): string => `#${id}{${rules.join(";")}}`;

export const CARD_STYLES = `
:root{${Object.entries(THINGS).map(([name, body]) => `--x-${name}:${picture(32, 32, body)}`).join(";")};${Object.entries(DRIFTS).map(([name, [width, d]]) => `--x-${name}:${drift(width, d)}`).join(";")}}
.fs-card[id]::after{content:"";position:absolute;inset:-28px -12px -20px;pointer-events:none;background:var(--it) var(--it-at)/var(--it-size) no-repeat,var(--cap) var(--cap-at) no-repeat}
${on("operatorCard", thing("gift", 26, "left", 26, "bottom", -18), snow("a", "left", 30))}
${on("caCard", thing("bell", 27, "right", 56, "top", -1), snow("d", "left", "42%"))}
${on("analysisCard", thing("snowman", 27, "right", 52, "top", -26), snow("b", "right", 22))}
${on("identityCard", thing("holly", 34, "left", -11, "top", -11), snow("c", "right", 26))}
${on("networkCard", thing("star", 30, "right", -10, "bottom", -11), snow("b", "left", "40%"))}
${on("rfCard", thing("gingerbread", 26, "right", 40, "top", -26), snow("c", "left", 116))}
${on("trafficCard", thing("stocking", 26, "right", 16, "bottom", 4), snow("a", "right", 28))}
${on("healthCard", thing("mug", 25, "left", 30, "top", -25), snow("d", "right", 74))}
${on("chartsCard", thing("bauble", 26, "right", 14, "bottom", 4), snow("c", "right", "9%"))}
${on("neighborsCard", thing("tree", 28, "right", 116, "top", -27), snow("a", "right", 72))}
${on("topologyCard", thing("cane", 30, "right", -9, "bottom", -10), snow("b", "left", "20%"))}
/* The night has its string of lights and a bulb before each title: no golden bell close under them, and the rest a shade softer */
:root:not([data-scheme=light]) .fs-card[id]::after{opacity:.9}
:root:not([data-scheme=light]) #caCard{--it:none}
@media (width<24rem){#chartsCard{--it:none}}
@media (min-width:48rem){${on("operatorCard", thing("gift", 38, "right", 20, "bottom", 1))}${on("chartsCard", thing("bauble", 29, "left", "36%", "top", -1))}}
@media (min-width:80rem){${on("rfCard", thing("gingerbread", 38, "right", 24, "bottom", 3))}${on("trafficCard", thing("stocking", 28, "left", "54%", "top", -4))}}

/* Messages (the wreath hangs in the conversation's head, below the lights), and the three dialogs people keep open: one each */
#smsView{position:relative}
@media (min-width:40rem){#smsView::before{content:"";position:absolute;z-index:1;top:6px;right:64px;width:128px;height:14px;pointer-events:none;background:var(--x-c)}}
@media (min-width:80rem){#smsView::after{content:"";position:absolute;z-index:1;top:23px;right:14rem;width:34px;height:34px;pointer-events:none;background:var(--x-wreath)}}
:is(#controlsDialog,#appearanceDialog,#settingsDialog) .modal-box::after{content:"";position:absolute;top:-1px;right:88px;width:28px;height:28px;pointer-events:none;background:var(--x-bauble) 0 0/100%}
@media (width<40rem){:is(#controlsDialog,#appearanceDialog,#settingsDialog) .modal-box::after{right:58px;width:22px;height:22px}}
#appearanceDialog .modal-box::after{background-image:var(--x-bell)}
#settingsDialog .modal-box::after{top:-3px;background-image:var(--x-stocking)}
`;
