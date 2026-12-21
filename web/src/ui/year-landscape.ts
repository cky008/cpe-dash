import type { Scene } from "../core/year-highlights.ts";
import { svg } from "./dom.ts";

/** Seven views of one valley, from sunrise to the lighthouse. Only the skyline encodes readings. */
const colors = {
  usage: ["#dae3ee","#b4cbe6","#83a9da","#4e80c7","#234c9c","#123776","#0c2656","#e4edf7","#b8d5f3","#ff6635","#ffb467"],
  day: ["#f9ddc0","#f4bd96","#e7936b","#c96d57","#aa4540","#842f39","#542534","#ffdfbb","#f6a476","#ff532a","#ff9f4e"],
  night: ["#384780","#334378","#23335f","#1b2956","#131f48","#0c1735","#071126","#163060","#13234c","#fff0b1","#ffbc66"],
  speed: ["#e6dcf3","#cdbbe3","#aca0d5","#888bc5","#5a64a1","#343e78","#1f2758","#e9e9fa","#aba9dc","#fc804d","#ffce7e"],
  devices: ["#d3e6dc","#adcec7","#83b6af","#559898","#2b7077","#175465","#0c384d","#cbe5de","#8ccbc2","#ff855c","#ffca82"],
  radio: ["#d1e4ff","#a2c6fc","#6a9bec","#4e7ddd","#2c57ae","#1a388d","#0d225f","#dfedfd","#98c2f6","#ed6c4a","#ffbc73"],
  end: ["#eac3be","#c499a7","#9c7797","#72597c","#50466e","#2a3359","#141e45","#eed1d1","#b695b6","#ee613b","#ffb965"],
} as const;
const suns = {
  usage: [381,268,115], day: [456,233,117], night: [604,142,67],
  speed: [471,235,104], devices: [327,249,86], radio: [471,283,126], end: [430,308,133],
} as const;
type Point = [number, number];
const shape = (d: string, fill: string, opacity = 1) => svg("path", { d, fill, opacity });
const line = (d: string, stroke: string, width: number, opacity = 1) =>
  svg("path", { d, fill: "none", stroke, opacity, "stroke-width": width, "stroke-linecap": "round", "stroke-linejoin": "round" });
const group = (x: number, y: number, scale: number, ...parts: SVGElement[]) =>
  svg("g", { transform: `translate(${x} ${y}) scale(${scale})` }, ...parts);
const repeat = (n: number, make: (i: number) => string) => Array.from({ length: n }, (_, i) => make(i)).join("");

function tower(x: number, y: number, k: number, ink: string, signal: string) {
  return group(x, y, k,
    line("M-26 0 0-189 26 0M0-189V-236M-17-152H17M-22-108H22M-23-77H23M-21-3 15-77-10-108 6-152-5-164M21-3-15-77 10-108-6-152 5-164M-17-115H17V-108H-17ZM-13-158H13V-152H-13ZM-13-193H13", ink, 2.4),
    line("M-13-207v30M13-207v30M0-206v28", ink, 4.7),
    svg("circle", { cx: 0, cy: -237, r: 5.2, fill: signal }),
    ...[21,38,56].map(r => line(`M${-r*.76} ${-237-r*.65}a${r} ${r} 0 0 0 0 ${r*1.3}M${r*.76} ${-237-r*.65}a${r} ${r} 0 0 1 0 ${r*1.3}`, signal, 2.3)));
}

function boat(x: number, y: number, k: number, hull: string, sail = "#fff") {
  return group(x, y, k, shape("M-35-8H36L26 0H-27Z", hull), shape("M-3-76-3-13H-32Z", sail),
    shape("M2-64V-13H25Z", hull), line("M0-82V-8", hull, 1.5), line("M-17 8h46m-59 8h47", sail, 3, .7));
}

export function landscape(scene: Scene, hours: (number | null)[] = []): SVGSVGElement {
  const c = colors[scene], night = scene === "night";
  const [cx, cy, r] = suns[scene];
  const canvas = svg("svg", { class: "yr-land", viewBox: "0 0 840 700", preserveAspectRatio: "xMaxYMax meet", "aria-hidden": "true" });
  const gradient = (name: string, a: string, b: string) => {
    const id = `yr-${scene}-${name}`;
    canvas.append(svg("defs", {}, svg("linearGradient", { id, x2: 0, y2: 1 },
      svg("stop", { "stop-color": a }), svg("stop", { offset: 1, "stop-color": b }))));
    return `url(#${id})`;
  };
  // Stable detail at every zoom, including after a locale switch.
  let seed = 709 + cx;
  const rand = (a: number, b: number) => {
    seed = seed * 16807 % 2147483647;
    return a + seed / 2147483647 * (b - a);
  };
  const n = (a: number, b: number) => Math.round(rand(a, b));
  function ridge(points: Point[], fill: string, rough: number, trees = 0) {
    let edge = `M${points[0]!.join(" ")}`, forest = "";
    function divide([x, y]: Point, [u, v]: Point, noise: number): void {
      if (u - x < 5) {
        const a = Math.round(u), b = Math.round(v);
        edge += `L${a} ${b}`;
        if (trees) {
          const height = n(3, trees), w = Math.ceil(height * .17);
          forest += `M${a-w} ${b+3}l${w} -${height} ${w} ${height}Z`;
        }
        return;
      }
      const t = rand(.37, .63), mid: Point = [x + (u-x)*t, y + (v-y)*t + rand(-noise, noise)];
      divide([x,y], mid, noise*.58);
      divide(mid, [u,v], noise*.58);
    }
    for (let i = 1; i < points.length; i++) divide(points[i-1]!, points[i]!, rough);
    canvas.append(shape(edge + "V518H0Z" + forest, fill));
  }
  if (night) canvas.append(shape(repeat(86, () => `M${n(0,840)} ${n(0,337)}h2v2h-2Z`), "#daebff", .62));
  if (scene === "radio") {
    canvas.append(svg("circle", { cx, cy, r: 208, fill: "#fff", opacity: .47 }));
    for (let i = 0; i < 5; i++) canvas.append(svg("circle", { cx, cy, r: 87+i*47, fill: "none", stroke: c[3], "stroke-opacity": .83-i*.127, "stroke-width": 1.8 }));
  } else {
    canvas.append(svg("circle", { cx, cy, r, fill: gradient("sun", c[9], c[10]) }),
      line(repeat(13, i => `M${n(cx-r-40,cx-r/4)} ${cy+i*5+n(-1,2)}h${n(10,r*1.8)}`), "#fff3dc", 1.3, .52),
      line(repeat(15, () => `M${n(10,735)} ${n(164,365)}h${n(28,186)}`), "#fffaf1", 1.4, night ? .18 : .55));
  }
  for (const i of [0,1] as const) {
    ridge([[0,386-i*14],[76,316+i*17],[210,235+i*57],[300,309+i*37],[390,288+i*52],[505,222+i*64],[610,292+i*27],[716,221+i*56],[767,243+i*45],[840,173+i*56]], c[i], 20);
  }
  canvas.append(line(repeat(18, () => `M${n(0,800)} ${n(299,403)}h${n(8,160)}`), "#fbfcff", 2.2, night ? .09 : .43));
  ridge([[0,298],[147,366],[245,334],[382,404],[518,343],[606,377],[735,348],[840,296]], c[2], 13, 6);
  if (scene === "usage") {
    canvas.append(tower(632,337,.91,c[6],c[9]));
    ridge([[0,443],[288,445],[384,470],[480,416],[551,363],[607,337],[635,328],[674,337],[714,347],[752,323],[826,275],[840,265]], c[3], 7, 8);
  } else ridge([[0,393],[53,358],[203,390],[336,441],[441,459],[660,458],[840,345]], c[3], 8, 10);
  if (scene === "radio") {
    canvas.append(tower(471,426,.605,c[6],c[3]));
    ridge([[0,410],[87,380],[174,418],[308,456],[414,428],[476,415],[620,448],[722,383],[840,320]], c[4], 9, 10);
  } else if (!night) ridge([[0,352],[109,392],[213,436],[324,470],[447,497],[593,454],[670,438],[781,378],[840,387]], c[4], 7, 17);
  if (scene !== "end" && scene !== "devices") ridge([[0,509],[361,513],[503,490],[593,468],[715,436],[840,390]], c[5], 8, 22);
  canvas.append(shape("M0 496h840V700H0Z", gradient("lake", c[8], c[7])),
    line(repeat(95, () => `M${n(3,827)} ${n(499,697)}h${n(8,103)}`), night ? "#83abf2" : "#fff", 1.8, .46),
    line(repeat(46, () => `M${n(cx-62,cx+22)} ${n(497,675)}h${n(12,75)}`), c[10], 2, .75));
  if (night) {
    const peak = Math.max(...hours.map(v => v ?? 0));
    hours.forEach((v, i) => {
      if (v === null || !peak) return;
      const x = 58 + i*31, height = Math.round(282*v/peak);
      let lights = "";
      for (let y = 503-height; y < 492; y += 9) for (let k = 4; k <= 19; k += 7) {
        if (rand(0,1) > .44) lights += `M${x+k} ${y}h3v3h-3Z`;
      }
      canvas.append(shape(`M${x} 496v-${height}h25V496Z`, v === peak ? "#e5924d" : c[5]),
        shape(`M${x} 499v${Math.round(height*.34)}h25V499Z`, v === peak ? "#ffcd96" : c[6], .45));
      if (lights) canvas.append(shape(lights, "#ffdc9e", .85));
    });
    canvas.append(line("M0 496H840", "#e9c89b", 2, .7));
  } else {
    canvas.append(shape("M0 483l241 14 110 6-106 4-48 5 52 3-249 4ZM840 497L633 499l-51 8 94 4-8 6 172 9Z", c[4]));
    if (scene !== "radio") canvas.append(group(scene === "devices" ? 525 : 171, 217, .82,
      line("M0 10q8-1 14 6 2-9 12-10M42 20q10 1 15 9 2-12 12-15M74-9q6 0 9 6 3-7 11-7", c[5], 2)));
  }
  if (scene === "speed") {
    // A train on the valley viaduct. The foreground trees and the lake frame its silhouette.
    canvas.append(
      shape("M0 416H840V429H0Z", c[6]),
      line("M0 414H840", c[3], 3),
      shape(repeat(9, i => `M${i*102-6} 428h102q-45 0-45 64v27h-12v-27q0-64-45-64Z`), c[6]),
      shape(repeat(9, i => `M${i*102+39} 525h12l-3 32h-6Z`), c[6], .12),
      line(repeat(16, i => `M${i*51+14} 517h28`), c[4], 1.8),
      group(100, 386, 1, shape("M0 0h444c39 0 57 9 89 21q9 5-7 6H0Z", "#fffef3"),
        shape("M0 19H528l9 5H0Z", "#ee6638"), shape("M466 2q20 2 44 12h-23Z", c[6]),
        shape(repeat(24, i => `M${i*19} 6h13v7h-13Z`), c[5]), line("M151 0v26M303 0v26", c[3], 2)),
      line("M32 395h159M104 379h196M57 407h104", "#fffef3", 2, .75));
  }
  if (scene === "usage" || scene === "radio") canvas.append(boat(367,564,.53,c[5]));
  if (scene === "day") canvas.append(boat(507,574,.76,c[5]), boat(356,542,.36,c[4]));
  if (scene === "devices") canvas.append(boat(445,596,1.56,c[6],"#ff713e"), boat(237,554,.72,c[6]), boat(559,540,.48,c[6]), boat(645,582,.61,c[6]), boat(331,527,.36,c[6]));
  if (scene === "end") canvas.append(shape("M555 700 665 654 743 539 840 485V700Z", c[5]), line("M585 694 674 651 748 545", "#ffdf9a", 1.8),
    shape("M713 582 722 364H750L765 563ZM716 362v-40h41v40ZM708 323 737 299 765 323Z", c[6]),
    shape("M719 463H755L759 495H718Z", "#ae5860"), shape("M722 327H751V352H722Z", "#ffe9b2"), shape("M720 329 258 285 720 351Z", "#fff2c4", .47));
  const start = scene === "usage" ? 455 : 579, level = scene === "end" ? 565 : night ? 628 : 581;
  let pines = `M840 ${level-14}L${start} 702H840Z`;
  for (let x = start; x < 850; x += n(4,16)) {
    const p = (x-start)/(850-start), y = Math.round(715+(level-715)*p) + n(-12,10);
    const height = Math.round(n(15,97)*p) + n(15,30), w = Math.ceil(height*.14);
    pines += `M${x} ${y-height}l-${w} ${height}h${2*w}Z`;
  }
  canvas.append(shape(pines, c[6]));
  return canvas;
}
