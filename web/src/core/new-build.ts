/**
 * A page left open over an upgrade runs the old console against the new daemon: the parts it has not
 * fetched yet are gone, and what it sends may no longer be what the daemon expects. The page finds out by
 * itself and reloads, without asking: the build writes into the page which build it is (a digest of the page
 * and of every hashed file it names), so one request for the daemon's page tells whether this one is still
 * the console being served.
 *
 * A reload never takes what someone is in the middle of. It waits for an open dialog to close, a field to be
 * left, unsaved work to be saved or dropped and a change that was sent to be answered, and happens then. It
 * always follows an answer of the daemon that is a moment old: a page that works is not left for one that
 * may not come.
 */

/** The name of the `<meta>` in which a console page says which build it is. */
export const BUILD_META = "fengsui-build";

const BUILD_TAG = /<meta\b[^>]*\bname\s*=\s*["']?fengsui-build["']?(?=[\s/>])[^>]*>/i;
const BUILD_CONTENT = /\bcontent\s*=\s*["']?([^"'\s/>]*)/i;
const BUILD_NAME = /^[0-9a-f]{8,64}$/;

/** A build's name as the page's `<meta>` gives it (`null`: none, or not a digest, as in a page the build has not filled in). */
export function buildNamed(content: string | null | undefined): string | null {
  const name = content?.trim().toLowerCase() ?? "";
  return BUILD_NAME.test(name) ? name : null;
}

/** The build a page says it is, read from its text. `null`: not the console's page (a proxy's sign-in page, an error page). */
export function buildOf(page: string): string | null {
  const tag = BUILD_TAG.exec(page)?.[0];
  return tag === undefined ? null : buildNamed(BUILD_CONTENT.exec(tag)?.[1]);
}

/**
 * The build to reload for: the daemon serves another console than this page is. Not a build this tab already
 * reloaded for: if the page is still the old one after that, something between the daemon and the browser
 * keeps handing it out, and a second reload would be the first of many.
 */
export function buildToReloadFor(own: string | null, served: string | null, reloadedFor: string | null): string | null {
  return own !== null && served !== null && served !== own && served !== reloadedFor ? served : null;
}

/** What the person is in the middle of on the page. */
export interface PageUse {
  /** A dialog is open over the page: a confirmation, a form, a report being read. */
  dialogOpen: boolean;
  /** The cursor is in a field. */
  typing: boolean;
  /** Something is filled in or staged that is not saved yet. */
  unsaved: boolean;
  /** A change this page sent is not answered yet: what came of it would be lost with the page. */
  writing: boolean;
}

export function mayReloadNow(use: PageUse): boolean {
  return !use.dialogOpen && !use.typing && !use.unsaved && !use.writing;
}

/** What is in the way is the person's to finish. A change on its way ends by itself, and nothing is said of it. */
const heldByPerson = (use: PageUse): boolean => use.dialogOpen || use.typing || use.unsaved;

/**
 * How long after the last text typed on the page the person still counts as filling something in. A form half
 * filled in a panel beside the page has no dialog over it and, once the cursor left its fields, nothing that
 * says it is unfinished: this gives it time. Switches and choices do not count: most take effect at once or
 * are confirmed in a dialog, and the parts that stage them say so themselves (`holdsUnsavedWork`).
 */
export const RECENT_TYPING_MS = 2 * 60_000;

export function typedLately(nowMs: number, lastTypedMs: number): boolean {
  return nowMs - lastTypedMs < RECENT_TYPING_MS;
}

/** After the daemon did not answer, how long a reload that waits leaves it alone before asking again. */
export const ASK_AGAIN_MS = 5_000;

export interface NewBuildDeps {
  /** The build this page is. */
  own(): string | null;
  /** The build the daemon serves now (`null`: what answered is not the console's page). */
  served(): Promise<string | null>;
  /** The build this tab last reloaded for. */
  remembered(): string | null;
  /** `false`: the tab cannot keep it. Such a page could not tell a second reload from the first, and does not reload by itself. */
  remember(build: string): boolean;
  use(): PageUse;
  reload(): void;
  /** A newer console is known and the reload has to wait for the person: said once. */
  waits?(): void;
  now(): number;
}

export class NewBuildWatch {
  readonly #deps: NewBuildDeps;
  #asking: Promise<boolean> | null = null;
  #waiting = false;
  #said = false;
  #reloading = false;
  #notBeforeMs = -Infinity;

  constructor(deps: NewBuildDeps) {
    this.#deps = deps;
  }

  /** A newer console is known and the reload waits for the person to finish what they are doing. */
  get pending(): boolean {
    return this.#waiting && !this.#reloading;
  }

  /**
   * Ask the daemon which console it serves. Another one than this page is reloaded for, at once or as soon
   * as nothing is in the way. Resolves to whether a reload is on its way.
   */
  check(): Promise<boolean> {
    if (this.#reloading) return Promise.resolve(true);
    this.#asking ??= this.#ask().finally(() => {
      this.#asking = null;
    });
    return this.#asking;
  }

  /**
   * Called every second. A reload that waits happens once nothing is in the way any more, after the daemon
   * was asked again: it may have been upgraded once more, put back, or be down. Resolves to whether the page reloads.
   */
  async settle(): Promise<boolean> {
    if (!this.pending) return false;
    const use = this.#deps.use();
    if (!mayReloadNow(use)) {
      this.#tell(use);
      return false;
    }
    if (this.#deps.now() < this.#notBeforeMs) return false;
    await this.check();
    return this.#reloading;
  }

  #tell(use: PageUse): void {
    if (this.#said || !heldByPerson(use)) return;
    this.#said = true;
    this.#deps.waits?.();
  }

  async #ask(): Promise<boolean> {
    const own = this.#deps.own();
    if (own === null) return false;
    let served: string | null;
    try {
      served = await this.#deps.served();
    } catch {
      served = null;
    }
    if (served === null) {
      // Nothing answered, or not the console: what is known stays as it is, and is not asked about every second
      this.#notBeforeMs = this.#deps.now() + ASK_AGAIN_MS;
      return this.pending;
    }
    this.#notBeforeMs = -Infinity;
    const target = buildToReloadFor(own, served, this.#deps.remembered());
    this.#waiting = target !== null;
    if (target === null) {
      this.#said = false;
      return false;
    }
    const use = this.#deps.use();
    if (!mayReloadNow(use)) {
      this.#tell(use);
      return true;
    }
    if (!this.#deps.remember(target)) {
      this.#waiting = false;
      return false;
    }
    this.#reloading = true;
    this.#deps.reload();
    return true;
  }
}
