import type { ContactRecord } from "../../../src/api-contract.ts";
import { buildPhoneLookupKeys, resolveRecipientPhone } from "../../../src/sms/phone.ts";
import { parseVcardContacts } from "../../../src/sms/vcard.ts";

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

/**
 * What importing a vCard file would do, counted before anything is sent, the way the daemon merges it:
 * a card whose number is already saved (or came earlier in the file) adds to that contact, any other is new.
 */
export function previewVcfImport(vcf: string, contacts: ReadonlyArray<ContactRecord>, defaultCountryCode: string): { cards: number; added: number; updated: number } {
  const known = [...contacts];
  let added = 0;
  let updated = 0;
  const cards = parseVcardContacts(vcf);
  for (const card of cards) {
    const phones = card.phones.map((p) => {
      const r = resolveRecipientPhone(p, defaultCountryCode);
      return r.ok ? r.phone : p;
    });
    if (phones.some((p) => contactOwning(known, p, defaultCountryCode))) {
      updated += 1;
    } else {
      added += 1;
      known.push({ id: `card-${added}`, name: card.name, phones, source: "vcard", updatedAt: "" });
    }
  }
  return { cards: cards.length, added, updated };
}
