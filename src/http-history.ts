import crypto from "node:crypto";
import { CpeControlValidationError } from "./control-error.ts";
import type { CpeMonitor } from "./cpe-monitor.ts";
import {
  HISTORY_CATEGORIES, type HistoryChange, type HistoryReview, readHistoryPolicy, removesHistory,
} from "./history-retention.ts";

export type HistoryControl = Pick<CpeMonitor, "timeseries" | "changeHistory">;

function changeFrom(body: Record<string, unknown>, history: HistoryControl): HistoryChange {
  const { timeseries: ring } = history;
  const keys = ["policy", "original", "forget", ...(body["preview"] === true ? ["preview"] : ["confirm", "reviewId", "confirmRemoval"])];
  const invalid = () => new CpeControlValidationError("Invalid history settings or confirmation.");
  const forget = body["forget"];
  if (Object.keys(body).some(k => !keys.includes(k)) || !Array.isArray(forget) || forget.length > HISTORY_CATEGORIES.length) throw invalid();
  let original, policy;
  try {
    original = readHistoryPolicy(body["original"], ring.demo);
    policy = readHistoryPolicy(body["policy"], ring.demo);
  } catch { throw invalid(); }
  if (JSON.stringify(original) !== JSON.stringify(ring.policy)) {
    throw new CpeControlValidationError("History settings have changed. Reopen Settings and check again.");
  }
  const erased = HISTORY_CATEGORIES.filter(k => !policy.categories[k] && forget.includes(k));
  if (erased.length !== forget.length) throw invalid();
  return { policy, original, forget: erased };
}

/** A preview grants no write permission. A destructive save must match a preview in this console session. */
export class HistoryEdits {
  readonly #reviews = new Map<string, { session: string; change: string; expires: number }>();
  #busy = false;

  async apply(history: HistoryControl, body: Record<string, unknown>, session: string): Promise<HistoryReview | null> {
    if (this.#busy) throw new CpeControlValidationError("History settings are being saved. Try again shortly.");
    const change = changeFrom(body, history);
    const { policy, forget } = change;
    const now = Date.now();
    const key = JSON.stringify(change);
    if (body["preview"] === true) {
      const reviewId = crypto.randomBytes(16).toString("hex");
      for (const [id, seen] of this.#reviews) {
        if (seen.expires <= now || seen.session === session || this.#reviews.size >= 32) this.#reviews.delete(id);
      }
      this.#reviews.set(reviewId, { session, change: key, expires: now + 300_000 });
      return { ok: true, reviewId, removal: await history.timeseries.review(policy, forget, now) };
    }
    if (body["confirm"] !== true) throw new CpeControlValidationError("Confirm the new history settings.");
    if (removesHistory(change)) {
      const id = body["reviewId"];
      const seen = typeof id === "string" && this.#reviews.get(id);
      if (body["confirmRemoval"] !== true || !seen || seen.expires <= now || seen.session !== session || seen.change !== key) {
        throw new CpeControlValidationError("Review and confirm the history removal again.");
      }
    } else if (Object.hasOwn(body, "reviewId") || Object.hasOwn(body, "confirmRemoval")) {
      throw new CpeControlValidationError("Unexpected history removal confirmation.");
    }
    this.#reviews.clear();
    this.#busy = true;
    try {
      await history.changeHistory(policy, forget);
      return null;
    } finally { this.#busy = false; }
  }
}
