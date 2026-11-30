import type { ContactRecord } from "../../../src/api-contract.ts";
import { buildPhoneLookupKeys } from "../../../src/sms/phone.ts";

/** The keys the contact book matches a number by, without the last-nine-digits key a number abroad can share. */
function exactKeys(phone: string, defaultCountryCode: string): string[] {
  return buildPhoneLookupKeys(phone, defaultCountryCode).filter((key) => !key.startsWith("tail9:"));
}

/**
 * The saved contact a number already belongs to, matched the way the daemon merges a save: a national and an
 * international spelling of one number are the same number. `null` when no contact has it.
 */
export function contactOwning(contacts: ReadonlyArray<ContactRecord>, phone: string, defaultCountryCode: string): ContactRecord | null {
  const wanted = new Set(exactKeys(phone, defaultCountryCode));
  if (wanted.size === 0) return null;
  return contacts.find((c) => c.phones.some((p) => exactKeys(p, defaultCountryCode).some((key) => wanted.has(key)))) ?? null;
}
