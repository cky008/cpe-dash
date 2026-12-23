/**
 * When the Christmas themes' easter eggs go off, as plain logic without a DOM: five quick clicks on the
 * mark, a click on the sleigh that waits in the footer or its word typed outside a field, a page left alone,
 * and the two days the mark wears a hat.
 * web/src/ui/eggs-christmas-2026.ts draws them. Nothing here is stored or sent.
 */

/** Clicks on the mark that start the snow, and the longest pause between two of them. */
export const SNOW_CLICKS = 5;
export const CLICK_GAP_MS = 700;
export const SLEIGH_WORD = "hohoho";
/** A longer pause starts the word again, so letters typed minutes apart never add up to it. */
export const KEY_GAP_MS = 2000;
export const IDLE_MS = 120_000;
/** The wait in a preview (`?eggs=fast` in the online demo). */
export const FAST_IDLE_MS = 5000;

/** True on the click that completes a quick run of `SNOW_CLICKS`; the next run starts from nothing. */
export class ClickRun {
  #count = 0;
  #last = Number.NEGATIVE_INFINITY;

  click(now: number): boolean {
    this.#count = now - this.#last <= CLICK_GAP_MS ? this.#count + 1 : 1;
    this.#last = now;
    if (this.#count < SNOW_CLICKS) return false;
    this.#count = 0;
    return true;
  }
}

/** True on the key that completes `SLEIGH_WORD`, in either case. */
export class TypedWord {
  #typed = "";
  #last = Number.NEGATIVE_INFINITY;

  key(key: string, now: number): boolean {
    if (now - this.#last > KEY_GAP_MS) this.#typed = "";
    this.#last = now;
    // A named key ("Enter", "Shift") breaks the word the way a wrong letter does
    this.#typed = key.length === 1 ? (this.#typed + key.toLowerCase()).slice(-SLEIGH_WORD.length) : "";
    if (this.#typed !== SLEIGH_WORD) return false;
    this.#typed = "";
    return true;
  }
}

/** The word as the whole content of a search box: a phone has no keys outside a field, so it types it there. */
export function isSleighWord(text: string): boolean {
  return text.trim().toLowerCase() === SLEIGH_WORD;
}

/** How far outside the waiting sleigh a click still counts: a fingertip is wider than a pointer. */
export const SLEIGH_SLACK_PX = 8;

/** Whether a click landed on the sleigh that waits in the footer. The one of the theme that is not worn is not drawn: its box is empty. */
export function onSleigh(x: number, y: number, box: { left: number; top: number; right: number; bottom: number }): boolean {
  if (box.right <= box.left || box.bottom <= box.top) return false;
  return x >= box.left - SLEIGH_SLACK_PX && x <= box.right + SLEIGH_SLACK_PX && y >= box.top - SLEIGH_SLACK_PX && y <= box.bottom + SLEIGH_SLACK_PX;
}

/** How long the page has been left alone. */
export class IdleWatch {
  readonly #waitMs: number;
  #last: number;
  #at = "";

  constructor(waitMs: number, now: number) {
    this.#waitMs = waitMs;
    this.#last = now;
  }

  touch(now: number): void {
    this.#last = now;
  }

  /** A pointer event counts only where the pointer went somewhere: browsers repeat it when the page moves under it. */
  move(x: number, y: number, now: number): boolean {
    const at = `${x},${y}`;
    if (at === this.#at) return false;
    this.#at = at;
    this.#last = now;
    return true;
  }

  idle(now: number): boolean {
    return now - this.#last >= this.#waitMs;
  }
}

/** 24 and 25 December by the browser's own calendar. */
export function isHatDay(date: Date): boolean {
  return date.getMonth() === 11 && (date.getDate() === 24 || date.getDate() === 25);
}

/** Report a found egg by its id in the edition (core/seasonal.ts); `greeting` is said when there is no theme to announce. */
export type EggFound<Id extends string = string> = (egg: Id, greeting: string | null) => void;
