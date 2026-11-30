/**
 * What an event listener threw, for the log: the emitters keep going past a listener that throws
 * (so polling never breaks), and this says so in the daemon's log instead of saying nothing. One
 * line per event at most once a minute (by the monotonic clock), with how many failures it left out,
 * so a listener that fails on every poll cannot fill the log.
 */
export class ListenerFailureLog {
  readonly #source: string;
  readonly #log: (line: string) => void;
  readonly #intervalMs: number;
  readonly #now: () => number;
  readonly #lastLoggedAt = new Map<string, number>();
  readonly #unlogged = new Map<string, number>();

  constructor(
    source: string,
    log: (line: string) => void,
    opts: { intervalMs?: number; now?: () => number } = {}
  ) {
    this.#source = source;
    this.#log = log;
    this.#intervalMs = opts.intervalMs ?? 60_000;
    this.#now = opts.now ?? (() => performance.now());
  }

  report(event: string, err: unknown): void {
    const now = this.#now();
    const last = this.#lastLoggedAt.get(event);
    if (last !== undefined && now - last < this.#intervalMs) {
      this.#unlogged.set(event, (this.#unlogged.get(event) ?? 0) + 1);
      return;
    }
    const left = this.#unlogged.get(event) ?? 0;
    this.#unlogged.delete(event);
    this.#lastLoggedAt.set(event, now);
    const reason = err instanceof Error ? err.message : String(err);
    const more = left > 0 ? ` (it failed ${left} more time${left === 1 ? "" : "s"} since the last line about it)` : "";
    try {
      this.#log(`[fengsui] A listener of the ${this.#source}'s "${event}" event failed: ${reason}${more}`);
    } catch {
      // A log that cannot be written must not break the emitter either
    }
  }
}
