import { type AuditLog, runAsActor } from "../audit-log.ts";
import type { ConsoleSettings } from "../console-settings.ts";
import { CpeControlValidationError } from "../control-error.ts";
import {
  type ForwardingChange,
  type ForwardingContext,
  type ForwardingStatus,
  changeForwarding,
  defaultForwarding,
  forwardingParts,
  forwardingTargets,
} from "./forwarding.ts";
import type { SmsMessageRecord, SmsSendResult } from "./types.ts";

export interface ForwardingStores {
  settings: Pick<ConsoleSettings, "smsForwarding" | "setSmsForwarding">;
  audit?: Pick<AuditLog, "record">;
}

interface ForwardingOptions {
  stores?: ForwardingStores;
  context: () => ForwardingContext;
  canSend: () => boolean;
  saveCursor: () => Promise<void>;
  send: (phones: string[], content: string, beforeSubmit: () => void) => Promise<SmsSendResult>;
}

type Result = NonNullable<ForwardingStatus["last"]>["outcome"];

/**
 * An owner-authorized copy of each newly seen incoming message. The SMS mirror's notification
 * cursor is saved before the first send. A crash may lose a copy but can never replay a paid send.
 * There is no separate poll, login, retry or durable outbox. Only SmsService sends.
 */
export class SmsForwarder {
  readonly #opts: ForwardingOptions;
  #last: ForwardingStatus["last"] = null;
  #pending = Promise.resolve();
  #saving = false;
  #stopped = false;

  constructor(options: ForwardingOptions) {
    this.#opts = options;
  }

  status(): ForwardingStatus {
    const current = this.#opts.stores?.settings.smsForwarding ?? defaultForwarding();
    return { ...current, last: this.#last && { ...this.#last } };
  }

  async change(change: ForwardingChange): Promise<ForwardingStatus> {
    const stores = this.#opts.stores;
    if (!stores || this.#saving || this.#stopped) throw new CpeControlValidationError("SMS forwarding settings are unavailable");
    const next = changeForwarding(stores.settings.smsForwarding, change, this.#opts.context());
    if (next.enabled && (change.action === "enable" || change.action === "add" || change.action === "resume") && !this.#opts.canSend()) {
      throw new CpeControlValidationError("Sending SMS is not available on this router");
    }
    this.#saving = true;
    try {
      await stores.settings.setSmsForwarding(next);
      stores.audit?.record({ action: "settings.forwarding", actor: { channel: "web" }, outcome: "applied", detail: `${change.action}, ${next.recipients.length} recipient(s)` });
      return this.status();
    } finally {
      this.#saving = false;
    }
  }

  /** The settings that could authorize a send when a listing started. */
  get revision(): number | null {
    if (this.#stopped || this.#saving) return null;
    const state = this.#opts.stores?.settings.smsForwarding;
    return state?.enabled && (state.pausedUntil ?? 0) <= this.#opts.context().now ? state.revision : null;
  }

  /** Called after marking the inbound UIDs, even for an already-read message. Never wait in a sync. */
  offer(incoming: readonly SmsMessageRecord[], revision: number | null): void {
    if (revision === null || revision !== this.revision || !incoming.length) return;
    const state = this.status();
    const context = this.#opts.context();
    const jobs = incoming.map((message) => ({ message, phones: forwardingTargets(state, message.phone, context) })).filter(({ phones }) => phones.length);
    if (!jobs.length) return;
    const saved = this.#opts.saveCursor().then(() => true, () => false);
    this.#pending = this.#pending.then(async () => {
      if (!(await saved)) {
        this.#record("failed");
        return;
      }
      for (const { message, phones } of jobs) {
        if (revision !== this.revision) break;
        const parts = forwardingParts(message.phone, message.content);
        if (!parts.length) continue;
        const check = () => {
          const eligible = forwardingTargets(state, message.phone, this.#opts.context());
          if (revision !== this.revision || !this.#opts.canSend() || !phones.every((phone) => eligible.includes(phone))) {
            throw new CpeControlValidationError("SMS forwarding stopped before submission");
          }
        };
        try {
          this.#record(await this.#forward(phones, parts, check));
        } catch {
          // A router refusal or an interrupted write is never a reason to submit the part again.
          this.#record("failed");
        }
      }
    }).catch(() => this.#record("failed"));
  }

  async #forward(phones: string[], parts: string[], check: () => void): Promise<Result> {
    let outcome: Result = "sent";
    let to = phones;
    for (const part of parts) {
      check();
      const result = await runAsActor({ channel: "system", label: "SMS forwarding" }, () => this.#opts.send(to, part, check));
      if (!result.ok) {
        outcome = "failed";
        // Only continue a multi-part message for recipients that got its beginning.
        to = to.filter((phone) => result.sentPhones.includes(phone) && !result.failedPhones.includes(phone));
        if (!to.length) break;
      } else if (result.timedOutWaitingStatus && outcome === "sent") outcome = "unconfirmed";
    }
    return outcome;
  }

  #record(outcome: Result): void {
    this.#last = { at: this.#opts.context().now, outcome };
    if (outcome === "failed") this.#opts.stores?.audit?.record({ action: "sms.forward", actor: { channel: "system" }, outcome: "failed" });
  }

  async drain(): Promise<void> {
    // A send's thread read-back can itself reveal a new incoming message.
    for (;;) {
      const current = this.#pending;
      await current;
      if (current === this.#pending) return;
    }
  }

  start(): void {
    this.#stopped = false;
  }

  stop(): void {
    this.#stopped = true;
  }
}
