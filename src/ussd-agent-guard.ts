import { CpeControlValidationError } from "./control-error.ts";
import type { UssdRequest } from "./cellular.ts";

/**
 * What a token or an AI agent may send as USSD. The console and Telegram are the owner and are not
 * held to it. An agent fills in `confirm: true` itself, and what it reads (an SMS, an operator's USSD
 * answer) may come from anyone, so the daemon keeps its own limits on what goes out to the network.
 */
export interface UssdAgentPolicy {
  /** `MCP_USSD_CODES`: the only codes an agent may start a session with; empty: every code the rules below let through. */
  codes: ReadonlyArray<string>;
  /** `MCP_USSD_LIMIT_PER_HOUR`: codes and replies an agent may send in an hour (`0`: none). */
  limitPerHour: number;
}

export const DEFAULT_USSD_AGENT_POLICY: Readonly<UssdAgentPolicy> = { codes: [], limitPerHour: 5 };

/**
 * A supplementary-service command (3GPP TS 22.030: `**` registers, `*#` asks, `##` erases, `#`
 * switches off), such as call forwarding, which could send the owner's calls (and the codes some
 * services read out by voice) elsewhere.
 */
const SUPPLEMENTARY_SERVICE = /^(\*\*|\*#|##|#)/;
/** Seven digits or more in a row: a phone number, as in a credit transfer or a forwarding code. */
const PHONE_NUMBER = /\d{7,}/;
const HOUR_MS = 60 * 60_000;

/** `MCP_USSD_CODES`: a comma-separated list; anything that is no USSD code is left out. */
export function parseUssdCodes(raw: string | undefined): string[] {
  const codes = (raw ?? "").split(",").map((part) => part.trim()).filter((part) => /^[0-9*#]{1,40}$/.test(part));
  return [...new Set(codes)];
}

export class UssdAgentGuard {
  policy: UssdAgentPolicy;
  readonly #now: () => number;
  /** When the last hour's sends went out (in memory: a restart starts the hour over). */
  #sentAtMs: number[] = [];

  constructor(policy: UssdAgentPolicy = DEFAULT_USSD_AGENT_POLICY, now: () => number = Date.now) {
    this.policy = policy;
    this.#now = now;
  }

  /** Refuse what an agent may not send, before any router session; a send that passes takes one of the hour's slots. */
  admit(request: UssdRequest): void {
    if (request.kind === "cancel") return;
    const { code } = request;
    if (PHONE_NUMBER.test(code)) {
      throw new CpeControlValidationError("Agents may not send a USSD code or answer that carries a phone number (seven digits or more); send it from the console or Telegram");
    }
    if (request.kind === "send") {
      const listed = this.policy.codes;
      if (listed.length > 0 && !listed.includes(code)) {
        throw new CpeControlValidationError("Agents may send only the USSD codes listed in MCP_USSD_CODES; send this one from the console or Telegram");
      }
      if (listed.length === 0 && SUPPLEMENTARY_SERVICE.test(code)) {
        throw new CpeControlValidationError("Agents may not send a supplementary-service code (one that starts with **, *#, ## or #, such as call forwarding); send it from the console or Telegram, or list it in MCP_USSD_CODES");
      }
    }
    const now = this.#now();
    this.#sentAtMs = this.#sentAtMs.filter((at) => now - at < HOUR_MS);
    if (this.#sentAtMs.length >= this.policy.limitPerHour) {
      throw new CpeControlValidationError(`Agents may send at most ${this.policy.limitPerHour} USSD codes and answers an hour (MCP_USSD_LIMIT_PER_HOUR); try again later or send it from the console`);
    }
    this.#sentAtMs.push(now);
  }
}
