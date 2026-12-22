/** Upgrade the regular headings, text and figures only when the page
 * can be read one step at a time. The same anchors work without JS. */
interface Step {
  chapter: HTMLHeadingElement;
  title: HTMLHeadingElement;
  copy: HTMLParagraphElement;
  figure: HTMLElement;
  image: HTMLImageElement;
}

function readSteps(tour: HTMLElement): Step[] {
  const steps: Step[] = [];
  let chapter: HTMLHeadingElement | undefined;
  let index = 0;
  const nodes = [...tour.children];
  while (index < nodes.length) {
    const node = nodes[index++];
    if (node instanceof HTMLHeadingElement && node.tagName === "H2" && node.id) {
      if (chapter && steps.at(-1)?.chapter !== chapter) return [];
      chapter = node;
      continue;
    }
    const copy = nodes[index++];
    const figure = nodes[index++];
    const image = figure?.querySelector("img");
    if (!chapter || !(node instanceof HTMLHeadingElement) || node.tagName !== "H3" || !node.id ||
        !(copy instanceof HTMLParagraphElement) || !(figure instanceof HTMLElement) || figure.tagName !== "FIGURE" || !image) return [];
    steps.push({ chapter, title: node, copy, figure, image });
  }
  return steps.at(-1)?.chapter === chapter ? steps : [];
}

function control(key: string, label: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset[key] = "";
  button.textContent = label;
  return button;
}

function caption(heading: HTMLHeadingElement): string {
  return heading.textContent?.replace(/^#/, "").trim() ?? "";
}

export function startTour(tour: HTMLElement): void {
  const steps = readSteps(tour);
  if (steps.length < 2) return;
  const zh = document.documentElement.lang.startsWith("zh");
  const count = document.createElement("span");
  count.className = "tour-count";
  const bar = document.createElement("div");
  bar.className = "tour-bar";
  const picker = document.createElement("select");
  const prompt = zh ? "选择步骤" : "Choose step";
  picker.setAttribute("aria-label", prompt);
  const label = document.createElement("label");
  label.textContent = prompt;
  label.append(picker);
  const meter = document.createElement("progress");
  meter.max = steps.length;
  meter.setAttribute("aria-label", zh ? "导览进度" : "Tour progress");
  const updates = document.createElement("span");
  updates.className = "sr-only";
  updates.setAttribute("role", "status");
  const tag = document.createElement("span");
  tag.textContent = zh ? "模拟数据" : "Demo data";
  bar.append(count, tag, label, updates);
  const nav = document.createElement("div");
  nav.className = "tour-controls";
  const prev = control("prev", zh ? "← 上一步" : "← Back");
  const next = control("next", zh ? "下一步 →" : "Next →");
  nav.append(prev, next);

  const dialog = document.createElement("dialog");
  const zoom = zh ? "放大截图" : "Enlarge screenshot";
  dialog.setAttribute("aria-label", zoom);
  const large = document.createElement("img");
  const close = control("close", zh ? "关闭 ×" : "Close ×");
  dialog.append(close, large);
  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", event => {
    if (event.target === dialog) dialog.close();
  });

  let group = document.createElement("optgroup");
  const chapters = new Set<HTMLHeadingElement>();
  for (const [index, { chapter, title, image }] of steps.entries()) {
    if (!chapters.has(chapter)) {
      chapters.add(chapter);
      group = document.createElement("optgroup");
      group.label = caption(chapter);
      picker.append(group);
    }
    group.append(new Option(`${index + 1}. ${caption(title)}`, title.id));
    if (typeof dialog.showModal === "function") {
      const open = control("zoom", "");
      open.setAttribute("aria-label", `${zoom} · ${image.alt}`);
      open.setAttribute("aria-haspopup", "dialog");
      image.replaceWith(open);
      open.append(image);
      open.addEventListener("click", () => {
        large.src = image.src;
        large.alt = image.alt;
        open.focus({ preventScroll: true });
        dialog.showModal();
        dialog.scrollTop = 0;
      });
    }
  }
  tour.prepend(bar, meter, nav);
  tour.append(dialog);
  tour.classList.add("tour-reader");
  const toc = document.querySelectorAll<HTMLAnchorElement>("[data-toc] a");
  const alternate = document.querySelector<HTMLAnchorElement>("header a[hreflang]");
  let active = 0;
  const render = (scroll: boolean) => {
    let id = "";
    try { id = decodeURIComponent(location.hash.slice(1)); } catch { /* malformed fragment */ }
    // The translations share an ordered set of steps. A language
    // change should keep the reader on the same screenshot.
    const found = steps.findIndex((step, index) => step.title.id === id || step.chapter.id === id || id === `step-${index + 1}`);
    // A skip link can move focus to the article without changing the
    // selected illustration. An empty fragment returns to the first step.
    if (found >= 0 || !id) active = Math.max(found, 0);
    const step = steps[active]!;
    if (dialog.open) dialog.close();
    for (const chapter of chapters) chapter.hidden = chapter !== step.chapter;
    for (const item of steps) item.title.hidden = item.copy.hidden = item.figure.hidden = item !== step;
    for (const link of toc) {
      if (decodeURIComponent(link.hash.slice(1)) === step.chapter.id) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    }
    if (alternate) alternate.hash = `step-${active + 1}`;
    picker.value = step.title.id;
    meter.value = active + 1;
    count.textContent = `${String(active + 1).padStart(2, "0")} / ${steps.length}`;
    updates.textContent = `${count.textContent} · ${caption(step.title)}`;
    const focus = document.activeElement;
    prev.disabled = active === 0;
    next.disabled = active === steps.length - 1;
    if (focus === next && next.disabled) prev.focus({ preventScroll: true });
    if (focus === prev && prev.disabled) next.focus({ preventScroll: true });
    if (scroll && (found !== -1 || !id)) tour.scrollIntoView({ block: "start" });
  };
  const go = (index: number) => {
    const item = steps[index];
    if (item && index !== active) location.hash = encodeURIComponent(item.title.id);
  };
  prev.addEventListener("click", () => go(active - 1));
  next.addEventListener("click", () => go(active + 1));
  picker.addEventListener("change", () => go(picker.selectedIndex));
  window.addEventListener("hashchange", () => render(true));
  render(Boolean(location.hash));
}
