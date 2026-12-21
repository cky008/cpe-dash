/**
 * An optional check that the internet answers through the router (`WAN_PROBE_URL`, off unless set). A router
 * can report itself connected (`901`) while nothing gets through: a stuck PDP context at the cell, an operator
 * black hole. With the check on, self-healing counts that as an outage too. It asks the address once a minute
 * with a `HEAD` request, follows no redirect and reads no body; any HTTP answer means the internet is there.
 */

export const WAN_PROBE_INTERVAL_MS = 60_000;
export const WAN_PROBE_TIMEOUT_MS = 5000;
/** Failed checks in a row before the internet counts as gone (one lost request is no outage). */
export const WAN_PROBE_FAILURES_BEFORE_DOWN = 3;

export interface WanProbeOptions {
  url: string;
  fetchImpl?: typeof fetch;
  intervalMs?: number;
  timeoutMs?: number;
  log?: (line: string) => void;
}

export class WanProbe {
  readonly url: string;
  readonly #fetch: typeof fetch;
  readonly #intervalMs: number;
  readonly #timeoutMs: number;
  readonly #log: (line: string) => void;
  #timer: ReturnType<typeof setInterval> | null = null;
  #failures = 0;
  #running: Promise<void> | null = null;

  constructor(opts: WanProbeOptions) {
    this.url = opts.url;
    this.#fetch = opts.fetchImpl ?? fetch;
    this.#intervalMs = opts.intervalMs ?? WAN_PROBE_INTERVAL_MS;
    this.#timeoutMs = opts.timeoutMs ?? WAN_PROBE_TIMEOUT_MS;
    this.#log = opts.log ?? (() => undefined);
  }

  /** The internet failed the last three checks in a row (until then, and with no check yet, it counts as there). */
  get down(): boolean {
    return this.#failures >= WAN_PROBE_FAILURES_BEFORE_DOWN;
  }

  start(): void {
    if (this.#timer) return;
    void this.check();
    this.#timer = setInterval(() => void this.check(), this.#intervalMs);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** One check (one at a time); resolves when it is done. */
  check(): Promise<void> {
    this.#running ??= this.#check().finally(() => {
      this.#running = null;
    });
    return this.#running;
  }

  async #check(): Promise<void> {
    const wasDown = this.down;
    let reason: string | null = null;
    try {
      const res = await this.#fetch(this.url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(this.#timeoutMs) });
      await res.body?.cancel().catch(() => undefined);
    } catch (err) {
      // A transport error can include the configured URL and a private query string.
      reason = err instanceof Error && err.name === "TimeoutError" ? "fetch timed out" : "fetch failed";
    }
    if (reason === null) {
      this.#failures = 0;
      if (wasDown) this.#log("[fengsui] The internet answers through the router again (WAN_PROBE_URL)");
      return;
    }
    this.#failures++;
    if (!wasDown && this.down) {
      this.#log(`[fengsui] The internet has not answered ${WAN_PROBE_FAILURES_BEFORE_DOWN} checks in a row (WAN_PROBE_URL): ${reason}. Self-healing counts this as an outage while the router still reports itself connected`);
    }
  }
}

/** A lock watch can poll these HTTPS services when the router has no WAN reading, or says it
 * is down. Using one literal address keeps a DNS outage from looking like a lost mobile link.
 * No value from the router, user, or the configurable WAN_PROBE_URL enters these requests. */
const LOCK_TARGETS = [
  "https://1.1.1.1/help",
  "https://captive.apple.com/hotspot-detect.html",
  "https://www.google.com/generate_204",
] as const;
export const LOCK_PROBE_INTERVAL_MS = 30_000;

/** Any HTTP answer over an authenticated TLS connection proves reachability, even when
 * the site redirects or declines HEAD. Stop the others as soon as one answers.
 * null means this round was cancelled and supplies no evidence either way. */
export async function checkLockInternet(fetchImpl: typeof fetch, cancelled: AbortSignal, timeoutMs = WAN_PROBE_TIMEOUT_MS): Promise<boolean | null> {
  if (cancelled.aborted) return null;
  const done = new AbortController();
  const signal = AbortSignal.any([cancelled, done.signal, AbortSignal.timeout(timeoutMs)]);
  const abort = new Promise<false>(resolve => signal.addEventListener("abort", () => resolve(false), { once: true }));
  try {
    const results = LOCK_TARGETS.map(async url => {
      const response = await fetchImpl(url, {
        method: "HEAD", redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", signal,
      });
      void response.body?.cancel().catch(() => undefined);
      if (response.status < 200 || response.status >= 600) throw new Error("No HTTP response");
      return true;
    });
    const up = await Promise.race([Promise.any(results).catch(() => false), abort]);
    return cancelled.aborted ? null : up;
  } finally { done.abort(); }
}
