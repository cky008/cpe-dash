import { RESTORE_FORM, type WriteCheck, formAttemptsText, noteFormAttempt } from "../device-access.ts";
import { CpeAnswerFormatError, CpeApiError, CpeTransportError } from "../session-errors.ts";

/**
 * A write with more than one written form on record, on a router nobody verified: the forms go out in
 * turn inside the one session, and reading the setting back after each decides. A form that reads back
 * as asked ends it; one the router refused, ignored or did not answer in time is followed by the next
 * (a timeout is read back first too: the request may have arrived). A read-back that fails, or that
 * does not say whether the form took, ends it there, since sending another form blind could undo one
 * that took. When no form took and the setting no longer reads as it did before, the earlier setting
 * is written back once, whatever ended the run: the forms ran out, a read-back failed, the write was
 * switched off meanwhile (`recheck`) or too long had passed for another form (`nextFormWithinMs`).
 * Only the end of the session itself leaves no way to write it back.
 *
 * A setting that read as asked before the write and after it proves nothing about the form sent: the
 * write is done, the form noted `unknown` and not remembered.
 *
 * Two things a router may need, both the caller's to say. Time: a router that applies a setting some
 * seconds after it answers is read again after a pause while the form does not show (`settle`), so a
 * slow form is not followed by the next one. Place: a form that keeps the setting on another page of
 * the router than the other forms brings its own read-back and write-back (`own`), and every place
 * the forms left changed is written back.
 *
 * A form's `send` throws when the router refused it. Where a refusal arrives as text in an answer
 * that otherwise looks fine (an AT command's `ERROR`), the form itself turns it into a `CpeApiError`:
 * a send that returns counts as answered.
 *
 * Every form tried is noted on the write's check (`WriteCheck.forms`: the form's name, what the
 * read-back showed, the router's code), which the write's record and the device report keep, so a
 * report from a real router says which form it takes. A router's verified writes never come here:
 * they send their one form.
 *
 * Not for a login or a password, a SIM PIN, an SMS, a USSD code or a reboot: those are sent once.
 */

/** Where a setting is read back and written back: the run's, or a form's own. */
export interface FormReadBack<S> {
  /** Read the setting back; `null` when the read failed. */
  read: () => Promise<S | null>;
  /** Whether the setting reads as it did before the write. */
  unchanged: (state: S) => boolean;
  /** Whether a read-back lacks what would say if a form took (the part written is missing from it). */
  unclear?: ((state: S) => boolean) | undefined;
  /** Write the setting from before back (one request); `null` where it cannot be, or must not be, written back. */
  restore: (() => Promise<unknown>) | null;
}

/** One written form of a write. */
export interface WrittenForm<S, N extends string = string> {
  /** Its name in the write's record: lower-case, the driver's own (`decimal`, `mask`). */
  name: N;
  /** The endpoint this form is written to, where it is not the run's. */
  endpoint?: string | undefined;
  /** Send it: one request. */
  send: () => Promise<unknown>;
  /** Whether the setting read back shows the router took this form. */
  took: (state: S) => boolean;
  /**
   * This form's own read-back, where it keeps the setting somewhere the run's read-back does not see.
   * Forms that share a place share the object.
   */
  own?: FormReadBack<S> | undefined;
}

/**
 * Time for a write to show: while a read-back does not show it, the setting is read again after a
 * pause, `reads` reads at most. A read that fails in between is read again too.
 */
export interface FormSettle {
  /** How many read-backs one request gets (1: no waiting). */
  reads: number;
  /** Wait before the next read: the session's own bounded wait, which throws once the session is over. */
  pause: () => Promise<void>;
}

export interface FormsRun<S, N extends string = string> extends FormReadBack<S> {
  /** The endpoint the forms are written to, as the write's record names it. */
  endpoint: string;
  check: WriteCheck;
  /** The forms in the order to try, each a different request. */
  forms: ReadonlyArray<WrittenForm<S, N>>;
  /** Told the form that took, so the next write to this router starts with it. Not told of one that changed nothing. */
  onForm?: ((name: N) => void) | undefined;
  /**
   * Asked before every form after the first (never before a write-back): it throws when the write may
   * no longer go out. What the forms left changed is written back, then its error is thrown.
   */
  recheck?: (() => void) | undefined;
  /**
   * A further form goes out only while this long has not passed since the run began, so that the
   * write-back still fits the session. Past it the run ends as if the forms had run out.
   */
  nextFormWithinMs?: number | undefined;
  /** The clock `nextFormWithinMs` is measured on (default `Date.now`). */
  now?: (() => number) | undefined;
  /** Where the router applies the setting some time after it answers. */
  settle?: FormSettle | undefined;
}

/**
 * What the forms came to: one took (`form`; or the setting already read as asked and still does),
 * none did, or it could not be told (`took: null`: a read-back failed, or lacks what would say).
 * `state` is the setting as last read: where the form that took keeps it, or where the last form sent
 * does when none took; `null` when that read failed.
 */
export type FormsResult<S, N extends string = string> =
  | { took: true; form: N; state: S }
  | { took: false; form: null; state: S }
  | { took: null; form: null; state: S | null };

/**
 * A failure of one request that leaves the session usable: the router's error code, a request that
 * got no answer (a timeout included) or an answer nobody could read. Anything else (the session's
 * deadline, a logout, a stop) ends the write at once.
 */
function failedRequest(err: unknown): boolean {
  if (err instanceof CpeApiError || err instanceof CpeTransportError || err instanceof CpeAnswerFormatError) return true;
  return typeof err === "object" && err !== null && "name" in err && err.name === "TimeoutError";
}

/** Send one request; its failure where the session goes on, `null` where it was answered. */
async function sendOnce(send: () => Promise<unknown>): Promise<{ error: unknown } | null> {
  try {
    await send();
    return null;
  } catch (error) {
    if (!failedRequest(error)) throw error;
    return { error };
  }
}

const codeOf = (failure: { error: unknown } | null): string | null => (failure?.error instanceof CpeApiError ? failure.error.code : null);

/**
 * Read a setting back until it shows what was written, the reads its request is given at most. The
 * last reading either way: `null` where that one failed.
 */
async function readBack<S>(place: FormReadBack<S>, settle: FormSettle | undefined, shows: (state: S) => boolean): Promise<S | null> {
  const reads = Math.max(1, settle?.reads ?? 1);
  let read = await place.read();
  for (let n = 1; n < reads && (read === null || !shows(read)); n += 1) {
    await settle?.pause();
    read = await place.read();
  }
  return read;
}

/** A place a form wrote to: the endpoint it was first written at, and its last reading. */
interface PlaceWritten<S> {
  endpoint: string;
  state: S;
}

/** What came of writing the changed places back: one that reads otherwise, one nobody could read (each the first such). */
interface WrittenBack<S> {
  differs: { state: S } | null;
  unread: { state: S | null } | null;
}

/**
 * Write every place the forms left changed back, once each, and read it back. A place without a
 * write-back is left as it reads; `lost` is the place whose last read-back said nothing, so its
 * reading here is an earlier one.
 */
async function writeBack<S>(run: FormReadBack<S> & Pick<FormsRun<S>, "check" | "settle">, places: ReadonlyMap<FormReadBack<S>, PlaceWritten<S>>, lost: { place: FormReadBack<S>; state: S | null } | null): Promise<WrittenBack<S>> {
  const back: WrittenBack<S> = { differs: null, unread: null };
  for (const [place, written] of places) {
    if (place.unchanged(written.state)) continue;
    if (!place.restore) {
      // Left as it reads where it cannot be written back: the caller reports the mismatch
      if (lost?.place === place) back.unread ??= { state: lost.state };
      else back.differs ??= { state: written.state };
      continue;
    }
    const failure = await sendOnce(place.restore);
    const read = await readBack(place, run.settle, place.unchanged);
    const same = read !== null && place.unchanged(read);
    const unread = read === null || (!same && place.unclear?.(read) === true);
    noteFormAttempt(run.check, written.endpoint, RESTORE_FORM, unread ? "unknown" : same ? "applied" : "differs", codeOf(failure));
    if (unread) back.unread ??= { state: read };
    else if (!same) back.differs ??= { state: read };
    if (read !== null) written.state = read;
  }
  return back;
}

/**
 * Send the forms in turn until one reads back as asked. Throws the last failure, saying what was tried,
 * when the router refused and the setting reads as before (nothing changed, or it was written back);
 * returns `took: false` when the router answered every form and none shows, or the setting was left
 * otherwise (a mismatch for the caller to report), and `took: null` when it could not be told.
 */
export async function sendInForms<S, N extends string = string>(run: FormsRun<S, N>): Promise<FormsResult<S, N>> {
  const { check, settle } = run;
  const now = run.now ?? Date.now;
  const startedAt = now();
  // Each place a form wrote to, in the order first written
  const places = new Map<FormReadBack<S>, PlaceWritten<S>>();
  const changed = (place: FormReadBack<S>): boolean => {
    const written = places.get(place);
    return written !== undefined && !place.unchanged(written.state);
  };
  let last: FormReadBack<S> | null = null;
  let refusal: { error: unknown } | null = null;
  // Why the run ended before its forms did: a read-back that said nothing (`lost`), or the write's gate (`denied`)
  let lost: { place: FormReadBack<S>; state: S | null } | null = null;
  let denied: { error: unknown } | null = null;
  for (const [n, form] of run.forms.entries()) {
    if (n > 0) {
      if (run.nextFormWithinMs !== undefined && now() - startedAt >= run.nextFormWithinMs) break;
      try {
        run.recheck?.();
      } catch (error) {
        denied = { error };
        break;
      }
    }
    const place = form.own ?? run;
    const endpoint = form.endpoint ?? run.endpoint;
    const failure = await sendOnce(form.send);
    const read = await readBack(place, settle, form.took);
    // A request that failed and left the setting as it was did not take, even where the setting already read as asked
    if (read !== null && form.took(read) && !(failure && place.unchanged(read))) {
      // As asked before this form and after it: done, but nothing the form can be credited with
      const proven = !place.unchanged(read) || changed(place);
      noteFormAttempt(check, endpoint, form.name, proven ? "applied" : "unknown", codeOf(failure));
      if (proven) run.onForm?.(form.name);
      return { took: true, form: form.name, state: read };
    }
    if (read === null || place.unclear?.(read)) {
      // Whether this form took cannot be told: no other form goes out blind
      noteFormAttempt(check, endpoint, form.name, "unknown", codeOf(failure));
      if (![...places.keys()].some(changed)) {
        if (failure) throw failure.error;
        return { took: null, form: null, state: read };
      }
      refusal = failure ?? refusal;
      lost = { place, state: read };
      break;
    }
    noteFormAttempt(check, endpoint, form.name, !place.unchanged(read) ? "differs" : codeOf(failure) !== null ? "refused" : "no_effect", codeOf(failure));
    places.set(place, { endpoint: places.get(place)?.endpoint ?? endpoint, state: read });
    last = place;
    refusal = failure ?? refusal;
  }
  const ended = last && places.get(last);
  if (!ended) throw new Error("A write needs at least one written form");
  // The place whose read-back said nothing is read again only where an earlier form had left it changed
  const unsettled = lost && !changed(lost.place) ? lost : null;
  const back = await writeBack(run, places, lost);
  if (denied) throw denied.error;
  if (back.differs) return { took: false, form: null, state: back.differs.state };
  const unread = back.unread ?? unsettled;
  if (unread) return { took: null, form: null, state: unread.state };
  if (refusal) throw sayingWhatWasTried(refusal.error, check);
  return { took: false, form: null, state: ended.state };
}

/** The last failure, its class and code as the router or the transport gave them, saying which forms went out. */
function sayingWhatWasTried(error: unknown, check: WriteCheck): unknown {
  if (error instanceof Error) error.message = `${error.message}; forms tried: ${formAttemptsText(check.forms)}; the setting reads as it did before`;
  return error;
}
