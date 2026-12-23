/**
 * Minimal DOM builder. Strings always become text nodes — never HTML — so untrusted data (SMS bodies,
 * sender names, DHCP host names) cannot inject markup; the dashboard never assigns `innerHTML`.
 */

export type Child = Node | string | number | null | undefined | false;

export interface Props {
  class?: string;
  title?: string;
  /** Attributes set verbatim (`aria-*`, `type`, `role`, …). */
  attrs?: Readonly<Record<string, string>>;
  data?: Readonly<Record<string, string>>;
  style?: string;
  on?: { [K in keyof HTMLElementEventMap]?: (event: HTMLElementEventMap[K]) => void };
}

const SVG_NS = "http://www.w3.org/2000/svg";

function append(parent: Node, children: ReadonlyArray<Child>): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.appendChild(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
  }
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props) {
    if (props.class) el.className = props.class;
    if (props.title) el.title = props.title;
    // Through the CSSOM, which the Content-Security-Policy's style-src does not govern (it allows no inline style)
    if (props.style) el.style.cssText = props.style;
    for (const [k, v] of Object.entries(props.attrs ?? {})) el.setAttribute(k, v);
    for (const [k, v] of Object.entries(props.data ?? {})) el.dataset[k] = v;
    const handlers = props.on ?? {};
    for (const key of Object.keys(handlers) as Array<keyof HTMLElementEventMap>) {
      const handler = handlers[key];
      if (handler) el.addEventListener(key, handler as EventListener);
    }
  }
  append(el, children);
  return el;
}

/** An SVG element with attributes (charts, gauges). */
export function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Readonly<Record<string, string | number>> = {}, ...children: SVGElement[]): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "style") el.style.cssText = String(v);
    else el.setAttribute(k, String(v));
  }
  for (const child of children) el.appendChild(child);
  return el;
}

/**
 * The click-outside layer of a daisyUI modal: its invisible button closes the dialog. It is named in
 * the console's language and left out of the tab order (the dialog's own close button and Esc do that).
 */
export function modalBackdrop(label: string): HTMLFormElement {
  return h("form", { class: "modal-backdrop", attrs: { method: "dialog" } }, h("button", { attrs: { tabindex: "-1" } }, label));
}

/**
 * A field's own error line, tied to the field (`aria-invalid`, `aria-describedby`) so it is read with
 * it; `say(null)` takes it away. What was typed stays in the field.
 */
export function fieldError(control: HTMLElement, id: string): { node: HTMLElement; say(text: string | null): void } {
  const node = h("p", { class: "text-xs text-error hidden", attrs: { id, "aria-live": "polite" } });
  return {
    node,
    say(text: string | null): void {
      node.textContent = text ?? "";
      node.classList.toggle("hidden", text === null);
      control.classList.toggle("input-error", text !== null);
      if (text === null) {
        control.removeAttribute("aria-invalid");
        control.removeAttribute("aria-describedby");
      } else {
        control.setAttribute("aria-invalid", "true");
        control.setAttribute("aria-describedby", id);
      }
    },
  };
}

/** A click-outside layer for a dialog that may hold unsaved work: `onClick` decides whether it closes. */
export function guardedBackdrop(label: string, onClick: () => void): HTMLDivElement {
  return h("div", { class: "modal-backdrop" }, h("button", { attrs: { type: "button", tabindex: "-1" }, on: { click: onClick } }, label));
}

/** `<svg class="ico …"><use href="#i-name"/></svg>` from the sprite in index.html. */
export function icon(name: string, cls = ""): SVGSVGElement {
  const el = svg("svg", { class: `ico ${cls}`.trim(), "aria-hidden": "true" });
  el.appendChild(svg("use", { href: `#i-${name}` }));
  return el;
}

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id} in index.html`);
  return el as T;
}

/** Where an element sits: the nearest ancestor with an id, the element indices down from it, and its name. */
export interface Place {
  anchor: string;
  path: number[];
  tag: string;
  label: string;
}

/** What names a control for the person using it: its own key, else its accessible label or text. */
function nameOf(el: Element): string {
  if (el instanceof HTMLElement && el.dataset["focusKey"]) return `#${el.dataset["focusKey"]}`;
  const own = el.getAttribute("aria-label") ?? el.getAttribute("name") ?? el.getAttribute("placeholder");
  return (own ?? el.textContent ?? "").trim().slice(0, 80);
}

/** The place of `el`, or null when no ancestor has an id. */
export function placeOf(el: Element): Place | null {
  const path: number[] = [];
  let node: Element = el;
  while (!node.id) {
    const parent = node.parentElement;
    if (!parent) return null;
    path.unshift(Array.prototype.indexOf.call(parent.children, node) as number);
    node = parent;
  }
  return { anchor: node.id, path, tag: el.tagName, label: nameOf(el) };
}

/**
 * The element now at `place`, if it is the same kind of control with the same name. A control with
 * its own `data-focus-key` is found by that key anywhere under the anchor (table rows move). One
 * without is found only where nothing else under the anchor shares its kind and name, so the focus
 * never lands on another row's "Lock" button.
 */
export function findPlace(place: Place): HTMLElement | null {
  const anchor = document.getElementById(place.anchor);
  if (!anchor) return null;
  if (place.label.startsWith("#")) {
    const keyed = anchor.querySelector(`[data-focus-key="${CSS.escape(place.label.slice(1))}"]`);
    return keyed instanceof HTMLElement && keyed.tagName === place.tag ? keyed : null;
  }
  let node: Element | null = anchor;
  for (const index of place.path) node = node?.children[index] ?? null;
  if (!(node instanceof HTMLElement) || node.tagName !== place.tag || nameOf(node) !== place.label) return null;
  let alike = 0;
  for (const other of anchor.getElementsByTagName(place.tag)) if (nameOf(other) === place.label && ++alike > 1) return null;
  return node;
}

/** Async actions under way, by the place of the button that started them (see `widgets.ts` runBusy). */
const busyPlaces = new Set<Place>();

export function markBusy(button: HTMLElement): void {
  button.setAttribute("aria-busy", "true");
  // Not `disabled`: a disabled button drops the keyboard focus to the page
  button.setAttribute("aria-disabled", "true");
  button.classList.add("btn-disabled");
  if (!button.querySelector(":scope > .fs-busy-spinner")) button.prepend(h("span", { class: "fs-busy-spinner loading loading-spinner loading-xs", attrs: { "aria-hidden": "true" } }));
}

export function clearBusy(button: HTMLElement): void {
  button.removeAttribute("aria-busy");
  button.removeAttribute("aria-disabled");
  button.classList.remove("btn-disabled");
  button.querySelector(":scope > .fs-busy-spinner")?.remove();
}

export function isBusy(button: HTMLElement): boolean {
  return button.getAttribute("aria-busy") === "true";
}

/** Keep an action's button busy across redraws until `done` is called. */
export function holdBusy(button: HTMLElement): () => void {
  markBusy(button);
  const place = placeOf(button);
  if (place) busyPlaces.add(place);
  return () => {
    if (place) {
      busyPlaces.delete(place);
      const now = findPlace(place);
      if (now) clearBusy(now);
    }
    clearBusy(button);
  };
}

/** A field text is typed into, not a switch, a choice or a button. */
export function textField(target: EventTarget | null): boolean {
  return target instanceof HTMLTextAreaElement || (target instanceof HTMLInputElement && !["checkbox", "radio", "button"].includes(target.type));
}

/** Whether the cursor is in a field of one of these boxes: text being typed or a choice being made, not a button or a switch last pressed. */
export function typingIn(...boxes: Element[]): boolean {
  const active = document.activeElement;
  if (!boxes.some((box) => box.contains(active))) return false;
  return active instanceof HTMLSelectElement || textField(active);
}

const unsavedWork = new Set<() => boolean>();

/**
 * A part of the page that can hold something not saved yet (a staged list, a rule half made) says so through
 * `check`, so the page does not reload itself over it (ui/new-build.ts). The answer is asked when it matters.
 */
export function holdsUnsavedWork(check: () => boolean): () => void {
  unsavedWork.add(check);
  return () => void unsavedWork.delete(check);
}

/** Whether a part of the page holds something that is not saved yet. */
export function unsavedWorkHeld(): boolean {
  for (const check of unsavedWork) if (check()) return true;
  return false;
}

/**
 * Replace all children (old nodes become unreachable and are collected with their listeners).
 *
 * Views redraw on every telemetry frame, so a redraw keeps what the person was doing: the focused
 * control gets the focus back (found where it was, by its name or `data-focus-key`), with its text and
 * caret if it is a text box; a box marked `data-keep-scroll` keeps its scroll position; and a button
 * whose action is still under way stays busy, so it cannot be pressed twice.
 */
export function mount(parent: Element, ...children: Child[]): void {
  const active = document.activeElement;
  const focused = active instanceof HTMLElement && active !== parent && parent.contains(active) ? placeOf(active) : null;
  const text = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? { value: active.value, start: active.selectionStart, end: active.selectionEnd } : null;
  // An instrument marked `data-anim` starts from the value it showed, so its CSS transition plays
  const drawn: Array<[Place, string]> = [];
  for (const el of parent.querySelectorAll<Element>("[data-anim]")) {
    const place = placeOf(el);
    const attr = el.getAttribute("data-anim") ?? "";
    const value = attr ? el.getAttribute(attr) : null;
    if (place && value !== null) drawn.push([place, value]);
  }
  const scrolled: Array<[Place, number, number]> = [];
  for (const box of parent.querySelectorAll<HTMLElement>("[data-keep-scroll]")) {
    const place = box.scrollTop || box.scrollLeft ? placeOf(box) : null;
    if (place) scrolled.push([place, box.scrollTop, box.scrollLeft]);
  }
  parent.replaceChildren();
  append(parent, children);
  if (parent.isConnected) {
    animateFrom(drawn);
    restore(parent, focused, text, scrolled);
  }
}

function animateFrom(drawn: ReadonlyArray<[Place, string]>): void {
  const moved: Array<[Element, string, string]> = [];
  for (const [place, before] of drawn) {
    const el = findPlace(place);
    const attr = el?.getAttribute("data-anim") ?? "";
    const after = attr ? el?.getAttribute(attr) : null;
    if (!el || after === null || after === undefined || after === before) continue;
    el.setAttribute(attr, before);
    moved.push([el, attr, after]);
  }
  if (moved.length === 0) return;
  // One layout read so the old values are drawn, then the new ones animate from them
  void moved[0]?.[0].getBoundingClientRect();
  for (const [el, attr, after] of moved) el.setAttribute(attr, after);
}

function restore(parent: Element, focused: Place | null, text: { value: string; start: number | null; end: number | null } | null, scrolled: ReadonlyArray<[Place, number, number]>): void {
  for (const [place, top, left] of scrolled) {
    const box = findPlace(place);
    if (box) {
      box.scrollTop = top;
      box.scrollLeft = left;
    }
  }
  for (const place of busyPlaces) {
    const button = findPlace(place);
    if (button && parent.contains(button)) markBusy(button);
  }
  if (!focused) return;
  const target = findPlace(focused);
  if (!target || !parent.contains(target)) return;
  if (text && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.type !== "checkbox" && target.type !== "radio") {
    target.value = text.value;
    target.focus({ preventScroll: true });
    if (text.start !== null && text.end !== null) target.setSelectionRange(text.start, text.end);
    return;
  }
  target.focus({ preventScroll: true });
}

export function setText(el: Element, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}

export function show(el: Element, visible: boolean): void {
  el.classList.toggle("hidden", !visible);
}

/** Restart a CSS animation class on an element. */
export function replay(el: HTMLElement, cls: string): void {
  el.classList.remove(cls);
  el.getBoundingClientRect(); // Flush the class removal before restarting the animation.
  el.classList.add(cls);
}

/**
 * Coalesce a burst of store updates into one render on the next frame: `speed` and `telemetry`
 * frames land together every poll, and a card subscribed to both would otherwise rebuild twice.
 * Nothing renders while the tab is hidden; the latest state renders once it is shown again.
 */
export function perFrame(fn: () => void): () => void {
  let queued = false;
  return () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      fn();
    });
  };
}

/** Debounce for input handlers. */
export function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): (...args: A) => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return (...args: A) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, ms);
  };
}
