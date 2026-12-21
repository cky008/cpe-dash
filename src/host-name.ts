import { createHash } from "node:crypto";
import type { TerminalHostEntry } from "./cpe-domain.ts";

// A router may be read-only and still require a decision about a former
// nickname. Keep a comparison key only for names changed for display.
// Neither the original name nor this key enters a snapshot or API reply.
const maskedNames = new WeakMap<TerminalHostEntry, string>();

export function trackHostName(host: TerminalHostEntry, original: string): TerminalHostEntry {
  if (original !== host.displayName) maskedNames.set(host, createHash("sha256").update(original).digest("hex"));
  return host;
}

export function maskedNameKey(host: TerminalHostEntry): string | undefined {
  return maskedNames.get(host);
}
