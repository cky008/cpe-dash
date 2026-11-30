import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ContactRecord } from "../src/api-contract.ts";
import { contactOwning, previewVcfImport } from "../web/src/core/contacts.ts";

const book: ContactRecord[] = [
  { id: "a", name: "Aoife", phones: ["+353830000001"], source: "manual", updatedAt: "2026-11-01T00:00:00.000Z" },
  { id: "b", name: "Ben", phones: ["+447700900123"], source: "vcard", updatedAt: "2026-11-01T00:00:00.000Z" },
];

describe("web core: whose number a new contact would take", () => {
  it("finds the contact that already has the number, in any spelling of it", () => {
    assert.equal(contactOwning(book, "+353830000001", "+353")?.id, "a");
    assert.equal(contactOwning(book, "083 000 0001", "+353")?.id, "a", "the national spelling is the same number");
    assert.equal(contactOwning(book, "00447700900123", "+353")?.id, "b");
  });

  it("finds none for a new number, an empty one, or one abroad that only ends the same", () => {
    assert.equal(contactOwning(book, "+353830000002", "+353"), null);
    assert.equal(contactOwning(book, "  ", "+353"), null);
    assert.equal(contactOwning(book, "+999830000001", "+353"), null, "the same last nine digits in another country");
  });
});

describe("web core: what a vCard import would do", () => {
  it("counts new cards and cards whose number is already saved, before anything is sent", () => {
    const vcf = [
      "BEGIN:VCARD", "VERSION:3.0", "FN:Aoife Work", "TEL;TYPE=CELL:083 000 0001", "END:VCARD",
      "BEGIN:VCARD", "VERSION:3.0", "FN:Cara", "TEL:+353830000002", "END:VCARD",
      "BEGIN:VCARD", "VERSION:3.0", "FN:Cara again", "TEL:+353 83 000 0002", "END:VCARD",
    ].join("\r\n");
    assert.deepEqual(previewVcfImport(vcf, book, "+353"), { cards: 3, added: 1, updated: 2 }, "Aoife's number is saved; the second Cara card matches the first");
  });

  it("finds nothing to import in a file with no cards", () => {
    assert.deepEqual(previewVcfImport("not a vcard", book, "+353"), { cards: 0, added: 0, updated: 0 });
  });
});
