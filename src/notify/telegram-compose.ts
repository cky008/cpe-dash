/**
 * The SMS drafts the Telegram bot keeps while someone writes one: one per chat, forum topic and person, so two
 * people (or two topics) never write into each other's draft. No I/O here, and every method returns before the bot
 * awaits anything: a Send tap is checked and taken in one synchronous step, so a second tap, an update Telegram
 * delivers again or an old card finds it taken. That holds within this process; nothing here claims a message
 * crossing a crash or a lost answer from the router goes out exactly once.
 */
import crypto from "node:crypto";

export type ComposePhase = "recipient" | "body" | "confirm" | "submitting";

/** Where a draft lives: the chat, the forum topic its card is in (`null`: none), and the person writing it. */
export interface ComposeScope {
  readonly chatId: string;
  readonly topic: number | null;
  readonly actorId: string;
}

export interface ContactPick {
  readonly name: string;
  readonly phone: string;
}

/** What the card says besides the draft: the last input refused, a setting changed, a send that failed. */
export interface ComposeNotice {
  readonly key: string;
  readonly params?: Readonly<Record<string, string | number>>;
}

/** How a card that no longer belongs to a live draft ends. */
export type ComposeEnding =
  | { readonly kind: "sent"; readonly segments: number }
  | { readonly kind: "unknown" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "expired" }
  | { readonly kind: "replaced" };

export interface ComposeDraft {
  readonly key: string;
  readonly scope: ComposeScope;
  /** Random, in every button of this draft: a button of another draft (or a made-up one) never matches. */
  readonly nonce: string;
  /** Raised by every change: buttons and prompts of an earlier revision no longer act. */
  revision: number;
  phase: ComposePhase;
  countryCode: string;
  countryOpen: boolean;
  details: boolean;
  phone: string | null;
  content: string | null;
  picks: ContactPick[];
  notice: ComposeNotice | null;
  /** The card the draft is shown on, and the one input prompt that takes a reply (groups); Telegram's own IDs. */
  panelMessageId: number | null;
  promptMessageId: number | null;
  expiresAtMs: number;
  /** Until when the Send button of this revision works. */
  confirmUntilMs: number;
  /** Set once the draft is over: the card shows this and takes no more taps. */
  ending: ComposeEnding | null;
  /** The card's edits run one at a time, the latest state last (bot-side bookkeeping). */
  rendering: Promise<void> | null;
  dirty: boolean;
}

/** Why a tap on a draft's button does nothing. */
export type ComposeTapRefusal = "stale" | "expired" | "busy";

/**
 * What a tap may do: act on `draft`, or nothing, and why. `ended` is this scope's draft that ran out of time just
 * now (whichever card was tapped), so its card can say so.
 */
export type ComposeTapCheck =
  | { readonly refusal: null; readonly draft: ComposeDraft }
  | { readonly refusal: ComposeTapRefusal; readonly ended: ComposeDraft | null };

export const DRAFT_TTL_MS = 15 * 60_000;
export const CONFIRM_TTL_MS = 2 * 60_000;
const MAX_DRAFTS = 200;
const CALLBACK_RE = /^([A-Za-z0-9_-]{16})\.(\d{1,6}):([a-z]{1,4})(?::([+0-9]{1,6}))?$/;

export function composeKey(scope: ComposeScope): string {
  return `${scope.chatId}|${scope.topic ?? ""}|${scope.actorId}`;
}

/** The callback data of a draft's button (always within Telegram's 64 bytes). */
export function composeCallback(draft: ComposeDraft, op: string, arg?: string | number): string {
  return `cs:${draft.nonce}.${draft.revision}:${op}${arg === undefined ? "" : `:${arg}`}`;
}

/** A draft button's callback data, read back; `null` when it is not one. */
export function parseComposeCallback(arg: string): { nonce: string; revision: number; op: string; arg: string | null } | null {
  const m = CALLBACK_RE.exec(arg);
  if (!m?.[1] || !m[2] || !m[3]) return null;
  return { nonce: m[1], revision: Number(m[2]), op: m[3], arg: m[4] ?? null };
}

export class ComposeRegistry {
  readonly #drafts = new Map<string, ComposeDraft>();
  readonly #randomNonce: () => string;

  constructor(opts: { randomNonce?: () => string } = {}) {
    this.#randomNonce = opts.randomNonce ?? (() => crypto.randomBytes(12).toString("base64url"));
  }

  get size(): number {
    return this.#drafts.size;
  }

  /**
   * The live draft of this scope. One past its time is taken away and given back as `expired`, so its card can say
   * so; one being sent never expires (its result is still to come).
   */
  lookup(scope: ComposeScope, nowMs: number): { draft: ComposeDraft | null; expired: ComposeDraft | null } {
    const key = composeKey(scope);
    const draft = this.#drafts.get(key) ?? null;
    if (!draft) return { draft: null, expired: null };
    if (draft.phase !== "submitting" && nowMs > draft.expiresAtMs) {
      this.#drafts.delete(key);
      draft.ending = { kind: "expired" };
      return { draft: null, expired: draft };
    }
    return { draft, expired: null };
  }

  /**
   * A new draft for this scope, replacing the one it has (returned as `replaced`). A draft being sent is never
   * replaced: `busy` is that draft, and nothing changes.
   */
  open(
    scope: ComposeScope,
    init: { countryCode: string; phone?: string | null; content?: string | null; phase: Exclude<ComposePhase, "submitting"> },
    nowMs: number
  ): { draft: ComposeDraft; replaced: ComposeDraft | null; busy: false } | { busy: true; draft: ComposeDraft } {
    const key = composeKey(scope);
    const current = this.#drafts.get(key);
    if (current?.phase === "submitting") return { busy: true, draft: current };
    const draft: ComposeDraft = {
      key,
      scope: { chatId: scope.chatId, topic: scope.topic, actorId: scope.actorId },
      nonce: this.#randomNonce(),
      revision: 1,
      phase: init.phase,
      countryCode: init.countryCode,
      countryOpen: false,
      details: false,
      phone: init.phone ?? null,
      content: init.content ?? null,
      picks: [],
      notice: null,
      panelMessageId: null,
      promptMessageId: null,
      expiresAtMs: nowMs + DRAFT_TTL_MS,
      confirmUntilMs: init.phase === "confirm" ? nowMs + CONFIRM_TTL_MS : 0,
      ending: null,
      rendering: null,
      dirty: false,
    };
    if (current) current.ending = { kind: "replaced" };
    this.#drafts.delete(key);
    this.#drafts.set(key, draft);
    this.#evict();
    return { draft, replaced: current ?? null, busy: false };
  }

  /** Is this the draft its scope has now (not replaced, cancelled, expired or sent)? */
  isLive(draft: ComposeDraft): boolean {
    return this.#drafts.get(draft.key) === draft && draft.ending === null;
  }

  /**
   * A change: a new revision (earlier buttons and the input prompt stop acting), the draft's time starts again, and
   * a new phase gets a fresh Send window.
   */
  change(draft: ComposeDraft, nowMs: number, update: Partial<Pick<ComposeDraft, "phase" | "countryCode" | "phone" | "content" | "notice">>): void {
    const phase = update.phase ?? draft.phase;
    Object.assign(draft, update);
    // What the card said about the last input, the contacts it offered and the open country list go with the change
    draft.notice = update.notice ?? null;
    draft.picks = [];
    draft.countryOpen = false;
    draft.revision += 1;
    draft.promptMessageId = null;
    draft.expiresAtMs = nowMs + DRAFT_TTL_MS;
    draft.confirmUntilMs = phase === "confirm" ? nowMs + CONFIRM_TTL_MS : 0;
  }

  /**
   * Whose button this is, checked before it does anything: this scope's live draft, the card it is on, and the
   * revision the card shows. Returns the draft, or why the tap does nothing.
   */
  checkTap(scope: ComposeScope, tap: { nonce: string; revision: number; messageId: number | undefined }, nowMs: number): ComposeTapCheck {
    const { draft, expired } = this.lookup(scope, nowMs);
    if (!draft) return { refusal: expired?.nonce === tap.nonce ? "expired" : "stale", ended: expired };
    if (draft.nonce !== tap.nonce) return { refusal: "stale", ended: null };
    if (draft.phase === "submitting") return { refusal: "busy", ended: null };
    if (draft.revision !== tap.revision || tap.messageId === undefined || draft.panelMessageId !== tap.messageId) return { refusal: "stale", ended: null };
    return { refusal: null, draft };
  }

  /**
   * Take the confirmation: from here the draft is being sent, and nothing (another tap, an old card, /cancel, a new
   * /new) changes or sends it again. `null` when the Send window of this revision has passed: nothing is taken.
   */
  consume(draft: ComposeDraft, nowMs: number): { phone: string; content: string } | null {
    if (!this.isLive(draft) || draft.phase !== "confirm" || nowMs > draft.confirmUntilMs || draft.phone === null || draft.content === null) return null;
    draft.phase = "submitting";
    draft.revision += 1;
    draft.promptMessageId = null;
    draft.confirmUntilMs = 0;
    return { phone: draft.phone, content: draft.content };
  }

  /** Who writes the live draft with this nonce (`null`: no such draft), to tell someone tapping another's card. */
  ownerOf(nonce: string): string | null {
    for (const draft of this.#drafts.values()) if (draft.nonce === nonce) return draft.scope.actorId;
    return null;
  }

  /** The draft is over (sent, cancelled, its send's result known): its card shows `ending`. */
  close(draft: ComposeDraft, ending: ComposeEnding): void {
    if (this.#drafts.get(draft.key) === draft) this.#drafts.delete(draft.key);
    draft.ending = ending;
    draft.revision += 1;
    draft.promptMessageId = null;
  }

  /** After a send that failed for sure: the draft is back at its confirmation, which needs a new tap. */
  reopen(draft: ComposeDraft, nowMs: number, notice: ComposeNotice): void {
    if (this.#drafts.get(draft.key) !== draft || draft.phase !== "submitting") return;
    this.change(draft, nowMs, { phase: "confirm", notice });
  }

  /** Every draft of a chat (unlinked, or became a supergroup), cancelled. */
  dropChat(chatId: string): void {
    for (const draft of [...this.#drafts.values()]) if (draft.scope.chatId === chatId && draft.phase !== "submitting") this.close(draft, { kind: "cancelled" });
  }

  /** At most MAX_DRAFTS drafts: the oldest that is not being sent goes first. */
  #evict(): void {
    for (const draft of this.#drafts.values()) {
      if (this.#drafts.size <= MAX_DRAFTS) return;
      if (draft.phase !== "submitting") this.close(draft, { kind: "expired" });
    }
  }
}
