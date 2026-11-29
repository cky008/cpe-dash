/**
 * The recipient policy and hourly budget for SMS an agent or a script sends. One guard is shared by
 * every non-console way in (MCP `send_sms` and REST `/api/sms/send` called with a Bearer token), so a
 * token cannot step around the MCP limits by calling REST instead. The console's own sends (a cookie
 * session, Telegram's confirmed cards, the CLI) never come here.
 */

export type AgentSmsSendPolicy = "known" | "any";

export type AgentSmsRefusalCode = "RECIPIENT_NOT_ALLOWED" | "SMS_RATE_LIMITED";

/** Refused before any session: nothing was sent. */
export class AgentSmsRefusal extends Error {
  readonly code: AgentSmsRefusalCode;
  /** The HTTP status REST answers with. */
  readonly statusCode: 403 | 429;

  constructor(code: AgentSmsRefusalCode, message: string) {
    super(message);
    this.name = "AgentSmsRefusal";
    this.code = code;
    this.statusCode = code === "SMS_RATE_LIMITED" ? 429 : 403;
  }
}

export interface AgentSmsGuardOptions {
  /** Whether the owner saved this number (a contact not filed by an agent) or messaged it before. */
  knowsRecipient: (phone: string) => boolean;
  /** A value, or a function read per send (the console's setting, else `MCP_SMS_SEND_POLICY`). */
  sendPolicy: AgentSmsSendPolicy | (() => AgentSmsSendPolicy);
  /** A value, or a function read per send (the console's setting, else `MCP_SMS_SEND_LIMIT_PER_HOUR`). */
  sendLimitPerHour: number | (() => number);
  now?: () => number;
}

/** A budget slot taken for one send; refunded only when no message reached the router. */
export interface AgentSmsReservation {
  refund(): void;
}

const HOUR_MS = 3_600_000;

export class AgentSmsGuard {
  readonly #knows: (phone: string) => boolean;
  readonly #policy: () => AgentSmsSendPolicy;
  readonly #limit: () => number;
  readonly #now: () => number;
  #sent: number[] = [];

  constructor(opts: AgentSmsGuardOptions) {
    const { sendPolicy, sendLimitPerHour } = opts;
    this.#knows = opts.knowsRecipient;
    this.#policy = typeof sendPolicy === "function" ? sendPolicy : () => sendPolicy;
    this.#limit = typeof sendLimitPerHour === "function" ? sendLimitPerHour : () => sendLimitPerHour;
    this.#now = opts.now ?? Date.now;
  }

  get sendPolicy(): AgentSmsSendPolicy {
    return this.#policy();
  }

  get sendLimitPerHour(): number {
    return this.#limit();
  }

  /**
   * Check every recipient against the policy and take one budget slot per recipient, before any
   * session. Slots are taken before the caller awaits, so concurrent calls cannot overshoot.
   */
  admit(phones: ReadonlyArray<string>): AgentSmsReservation {
    if (this.sendPolicy === "known") {
      const unknown = phones.filter((phone) => !this.#knows(phone));
      if (unknown.length > 0) {
        throw new AgentSmsRefusal(
          "RECIPIENT_NOT_ALLOWED",
          "MCP_SMS_SEND_POLICY=known: the recipient must be a contact the user saved (not one added through MCP or a token) or have been messaged from this router before"
        );
      }
    }
    const now = this.#now();
    this.#sent = this.#sent.filter((ts) => now - ts < HOUR_MS);
    const limit = this.sendLimitPerHour;
    if (this.#sent.length + phones.length > limit) {
      throw new AgentSmsRefusal("SMS_RATE_LIMITED", `MCP send budget exhausted (${limit} per hour, shared by MCP and token REST calls)`);
    }
    const taken = phones.map(() => now);
    this.#sent.push(...taken);
    let refunded = false;
    return {
      refund: () => {
        if (refunded) return;
        refunded = true;
        for (const ts of taken) {
          const slot = this.#sent.lastIndexOf(ts);
          if (slot >= 0) this.#sent.splice(slot, 1);
        }
      },
    };
  }
}
