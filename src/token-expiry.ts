import type { TOKEN_LIFETIMES_DAYS } from "./console-policy.ts";

/** How long the API_TOKEN a new install imports from `.env` works, unless its owner renews it (the owner asked for a short time, 2026-12-24). */
export const IMPORTED_TOKEN_LIFETIME_DAYS: (typeof TOKEN_LIFETIMES_DAYS)[number] = 7;

/** What there is to tell about that token, in order: it was imported and will expire, it expires within a day, it has expired. */
export const EXPIRY_STAGES = ["imported", "soon", "expired"] as const;
export type ExpiryStage = (typeof EXPIRY_STAGES)[number];

/** Kept on the token: the last stage its owner was alerted about, and the last one read in the console. A new lifetime starts at the stage it is in. */
export interface ExpiryTold {
  alerted: ExpiryStage | null;
  read: ExpiryStage | null;
}

/** A stage its owner is to be alerted about now. */
export interface ExpiryAlert {
  name: string;
  expiresAtIso: string;
  stage: ExpiryStage;
}

const SOON_MS = 86_400_000;

/** `null`: it never expires. */
export function expiryStage(expiresAtIso: string | null, nowMs: number): ExpiryStage | null {
  if (expiresAtIso === null) return null;
  const leftMs = Date.parse(expiresAtIso) - nowMs;
  return leftMs <= 0 ? "expired" : leftMs <= SOON_MS ? "soon" : "imported";
}

/** Whether `stage` comes after the last one told. */
export function isNewStage(stage: ExpiryStage, told: ExpiryStage | null): boolean {
  return told === null || EXPIRY_STAGES.indexOf(stage) > EXPIRY_STAGES.indexOf(told);
}
