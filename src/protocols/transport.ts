import type { AnswerShapes } from "../answer-shapes.ts";
import { CpeAnswerFormatError, CpeTransportError, routerPathLabel } from "../session-errors.ts";
import { readBoundedResponseText } from "../http-body.ts";
import { parseJsonSafeNullProto } from "../json-safe.ts";

/**
 * HTTP to the router for the driver families, inside one session: the base address was checked by
 * `normalizeCpeUrl` (LAN hosts only), every request stays on that origin, redirects are refused
 * unless a login asks to read one (`redirect: "manual"`), answers are capped at 1 MiB, and each
 * request ends with the session's deadline or its own timeout, whichever comes first. Cookies the
 * router sets live only as long as the session.
 */

export const MAX_ANSWER_BYTES = 1024 * 1024;

const COOKIE_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const COOKIE_VALUE = /^[A-Za-z0-9!#$%&'()*+./:<=>?@[\]^_`{|}~-]{0,512}$/;
const MAX_COOKIES = 16;

/** A stale keep-alive socket: the request never reached the router, so a GET may go again. */
const STALE_SOCKET_CODES: ReadonlySet<string> = new Set(["UND_ERR_SOCKET", "UND_ERR_CLOSED", "ECONNRESET", "EPIPE"]);

/**
 * A signal that aborts after `ms`, on a timer of its own that is cleared once the work is done.
 * `AbortSignal.timeout()`'s timer does not keep the process alive: with a router that never answers
 * and nothing else pending, Node 22 ends before the deadline fires.
 */
export function deadlineSignal(ms: number): { signal: AbortSignal; clear(): void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

export interface LanHttpOptions {
  /** The router's base address (`normalizeCpeUrl`). */
  baseUrl: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  /** The session's deadline and cancellation. */
  signal: AbortSignal;
  /** Where the reads a driver names leave the structure of their answers (`saw`). */
  answers?: AnswerShapes;
}

export interface LanRequest {
  method: "GET" | "POST";
  /** Path on the router, starting with `/`; `query` adds parameters. */
  path: string;
  query?: ReadonlyArray<readonly [string, string]>;
  body?: string;
  contentType?: string;
  /** A path on the router sent as `Referer` (several families check it). */
  referer?: string;
  headers?: Readonly<Record<string, string>>;
  /** Read a redirect instead of failing on it (only for a login that answers with one). */
  redirect?: "error" | "manual";
  timeoutMs?: number;
  /** A read whose answer's structure the device report shows, by this name (`saw` says which reads may). */
  shown?: string;
}

export interface LanResponse {
  status: number;
  text: string;
  /** `Location` of a redirect read with `redirect: "manual"`. */
  location: string | null;
}

/** A request a session owes the router before it ends (`sent`: its one send, once it began). */
interface OwedRequest {
  send: () => Promise<void>;
  sent: Promise<void> | null;
}

export class LanHttp {
  readonly baseUrl: string;
  readonly #origin: string;
  readonly #fetchImpl: typeof fetch;
  readonly #timeoutMs: number;
  /** What requests end with: the session's signal, then the signal of its logout, then nothing goes out. */
  #signal: AbortSignal;
  /** The session's own signal (its deadline, a stop), whatever requests end with by now. */
  readonly #session: AbortSignal;
  readonly #cookies = new Map<string, string>();
  readonly #owed: OwedRequest[] = [];
  readonly #answers: AnswerShapes | undefined;

  constructor(options: LanHttpOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#origin = new URL(this.baseUrl).origin;
    this.#fetchImpl = options.fetchImpl;
    this.#timeoutMs = options.timeoutMs;
    this.#signal = options.signal;
    this.#session = options.signal;
    this.#answers = options.answers;
  }

  /**
   * The router answered the read `request` with `answer` (its text or its parsed JSON): its structure
   * goes to the device report, no value of it. Only a read says so, under a fixed name; never the login
   * or logout, an answer to a write, messages, devices, Wi-Fi or access point settings. Hands `answer` back.
   */
  saw<T>(request: string, answer: T): T {
    this.#answers?.note(request, answer);
    return answer;
  }

  /** Aborts when the session is cut short (its deadline, a stop): work that waits on anything but a request watches it. */
  get cut(): AbortSignal {
    return this.#session;
  }

  /**
   * Wait `ms` inside the session. Rejects with the signal's reason as soon as the session is cut
   * short, so work that waits for the router to follow ends there, on a transport that sends nothing,
   * instead of waking when the logout's requests go out or after them.
   */
  sleep(ms: number): Promise<void> {
    const signal = this.#session;
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Take on a request the session owes the router from now on, whatever cuts it short: the connect
   * after a disconnect. The function it returns sends it, once however often it is called (the work
   * calls it where it would have sent the request). A send that died with the session counts as not
   * sent: it may never have left, so it stays owed, and the client sends what is still owed on the
   * signal of its logout, before it logs out (`settleOwed`). A session already cut short takes on
   * nothing: what the request would follow (the disconnect) can no longer go out, so nothing is owed,
   * and the work ends here with the cut's reason (a read the cut failed and the work took as unknown
   * must not lead to a connect at the session's end).
   */
  owe(send: () => Promise<void>): () => Promise<void> {
    if (this.#session.aborted) throw this.#session.reason instanceof Error ? this.#session.reason : new Error("The router session was cut short");
    const owed: OwedRequest = { send, sent: null };
    this.#owed.push(owed);
    return () => this.#sendOwed(owed);
  }

  /** Something is still owed: taken on and not sent. */
  get owes(): boolean {
    return this.#owed.some((owed) => owed.sent === null);
  }

  #sendOwed(owed: OwedRequest): Promise<void> {
    if (owed.sent) return owed.sent;
    const signal = this.#signal;
    const sending: Promise<void> = owed.send().catch((err: unknown) => {
      if (signal.aborted && owed.sent === sending) owed.sent = null;
      throw err;
    });
    owed.sent = sending;
    return sending;
  }

  /** Send every request still owed, in the order they were taken on; never throws (the client, before its logout). */
  async settleOwed(): Promise<void> {
    for (const owed of [...this.#owed]) {
      // A send under way is waited for: if it dies with the session, the request is owed again
      if (owed.sent) await owed.sent.catch(() => undefined);
      if (!owed.sent) await this.#sendOwed(owed).catch(() => undefined);
    }
  }

  /** The session is over: nothing goes out any more, whoever still holds this transport. */
  close(): void {
    this.#signal = AbortSignal.abort(new Error("The router session is over: nothing more is sent in it"));
  }

  get origin(): string {
    return this.#origin;
  }

  /** The value of a cookie the router set in this session (`undefined` when none). */
  cookie(name: string): string | undefined {
    return this.#cookies.get(name);
  }

  get hasCookies(): boolean {
    return this.#cookies.size > 0;
  }

  clearCookies(): void {
    this.#cookies.clear();
  }

  /**
   * Keep a cookie the router's own page writes in the browser (a login page that copies the session
   * id into cookies of its own, which its later requests must carry). It lives as long as the
   * session, like the ones the router sets; a name or a value no cookie may have is refused.
   */
  setCookie(name: string, value: string): void {
    if (!COOKIE_NAME.test(name) || !COOKIE_VALUE.test(value) || value === "") throw new Error(`Refusing the cookie "${name.slice(0, 32)}"`);
    if (this.#cookies.has(name) || this.#cookies.size < MAX_COOKIES) this.#cookies.set(name, value);
  }

  /** Requests from now on end with `signal` (the `finally` logout, after the session's own deadline). */
  retarget(signal: AbortSignal): void {
    this.#signal = signal;
  }

  /** `http://<router>` + `path`, refused when it would leave the router's origin. */
  url(path: string, query: ReadonlyArray<readonly [string, string]> = []): string {
    if (!path.startsWith("/") || path.startsWith("//") || /[\\@#\s]/.test(path)) throw new Error(`Refusing router path "${routerPathLabel(path).slice(0, 64)}"`);
    const url = new URL(`${this.baseUrl}${path}`);
    if (url.origin !== this.#origin) throw new Error("Refusing a request outside the router's address");
    for (const [key, value] of query) url.searchParams.append(key, value);
    return url.toString();
  }

  async request(req: LanRequest): Promise<LanResponse> {
    const url = this.url(req.path, req.query);
    const headers: Record<string, string> = { Accept: "application/json, text/javascript, text/html, application/xml, */*; q=0.01", ...req.headers };
    if (req.referer !== undefined) headers["Referer"] = this.url(req.referer);
    if (req.contentType !== undefined) headers["Content-Type"] = req.contentType;
    const cookie = [...this.#cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    if (cookie) headers["Cookie"] = cookie;
    const label = `${req.method} ${routerPathLabel(req.path)}`;
    for (let attempt = 0; ; attempt++) {
      // A session that is cut short or over hands nothing to the socket
      if (this.#signal.aborted) throw this.#signal.reason instanceof Error ? this.#signal.reason : new Error("The router session is over");
      const timeout = deadlineSignal(req.timeoutMs ?? this.#timeoutMs);
      const signal = AbortSignal.any([this.#signal, timeout.signal]);
      try {
        let res: Response;
        try {
          res = await this.#fetchImpl(url, { method: req.method, headers, body: req.body, redirect: req.redirect ?? "error", signal });
        } catch (err) {
          if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : err;
          const failure = new CpeTransportError(req.method, req.path, err);
          if (req.method === "GET" && failure.causeCode !== null && STALE_SOCKET_CODES.has(failure.causeCode) && attempt < 2) continue;
          throw failure;
        }
        this.#keepCookies(res.headers);
        let text: string;
        try {
          text = await readBoundedResponseText(res, MAX_ANSWER_BYTES);
        } catch (err) {
          if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : err;
          throw new CpeAnswerFormatError(`${label}: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (req.shown !== undefined && res.ok) this.saw(req.shown, text);
        const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
        return { status: res.status, text, location };
      } finally {
        timeout.clear();
      }
    }
  }

  /** A GET whose answer must be JSON (2xx). */
  async getJson(path: string, opts: Omit<LanRequest, "method" | "path" | "body"> = {}): Promise<unknown> {
    return jsonAnswer(await this.request({ ...opts, method: "GET", path }), `GET ${routerPathLabel(path)}`);
  }

  /** A POST of a JSON body whose answer must be JSON (2xx). */
  async postJson(path: string, body: unknown, opts: Omit<LanRequest, "method" | "path" | "body" | "contentType"> = {}): Promise<unknown> {
    const res = await this.request({ ...opts, method: "POST", path, body: JSON.stringify(body), contentType: "application/json; charset=UTF-8" });
    return jsonAnswer(res, `POST ${routerPathLabel(path)}`);
  }

  /** A POST of form fields (`application/x-www-form-urlencoded`) whose answer must be JSON (2xx). */
  async postForm(path: string, fields: ReadonlyArray<readonly [string, string]>, opts: Omit<LanRequest, "method" | "path" | "body" | "contentType"> = {}): Promise<unknown> {
    const body = new URLSearchParams(fields.map(([k, v]) => [k, v])).toString();
    const res = await this.request({ ...opts, method: "POST", path, body, contentType: "application/x-www-form-urlencoded; charset=UTF-8" });
    return jsonAnswer(res, `POST ${routerPathLabel(path)}`);
  }

  #keepCookies(headers: Headers): void {
    const lines = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
    for (const line of lines.slice(0, MAX_COOKIES)) {
      const pair = (line.split(";")[0] ?? "").trim();
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
      if (!COOKIE_NAME.test(name) || !COOKIE_VALUE.test(value)) continue;
      const expired = /;\s*max-age=0\b/i.test(line) || value === "" || value === "deleted";
      if (expired) this.#cookies.delete(name);
      else if (this.#cookies.has(name) || this.#cookies.size < MAX_COOKIES) this.#cookies.set(name, value);
    }
  }
}

/** The JSON of a 2xx answer (null-prototype objects); anything else is an answer FengSui cannot read. */
export function jsonAnswer(res: LanResponse, label: string): unknown {
  if (res.status < 200 || res.status >= 300) throw new CpeAnswerFormatError(`${label}: HTTP ${res.status}`);
  return parseJsonText(res.text, label);
}

export function parseJsonText(text: string, label: string): unknown {
  try {
    return parseJsonSafeNullProto(text);
  } catch {
    throw new CpeAnswerFormatError(`${label}: the answer is not JSON`);
  }
}
