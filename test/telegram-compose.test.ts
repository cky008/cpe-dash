import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONFIRM_TTL_MS, ComposeRegistry, DRAFT_TTL_MS, type ComposeScope, composeCallback, composeKey, parseComposeCallback } from "../src/notify/telegram-compose.ts";

const T0 = 1_000_000;
const alice: ComposeScope = { chatId: "-1004", topic: 77, actorId: "1001" };
const bob: ComposeScope = { chatId: "-1004", topic: 77, actorId: "1002" };
const aliceElsewhere: ComposeScope = { chatId: "-1004", topic: 78, actorId: "1001" };

/** What a tap may do, as one word: the draft it acts on (`"ok"`) or why it does nothing. */
function verdict(drafts: ComposeRegistry, scope: ComposeScope, tap: { nonce: string; revision: number; messageId: number | undefined }, now: number, expect?: object): string {
  const checked = drafts.checkTap(scope, tap, now);
  if (checked.refusal === null) {
    if (expect) assert.equal(checked.draft, expect);
    return "ok";
  }
  return checked.refusal;
}

function registry(): ComposeRegistry {
  let seq = 0;
  return new ComposeRegistry({ randomNonce: () => `nonce${String(++seq).padStart(11, "0")}` });
}

describe("Telegram SMS drafts", () => {
  it("keeps one draft per chat, topic and person", () => {
    const drafts = registry();
    const a = drafts.open(alice, { countryCode: "+353", phase: "recipient" }, T0);
    const b = drafts.open(bob, { countryCode: "+353", phase: "recipient" }, T0);
    const c = drafts.open(aliceElsewhere, { countryCode: "+353", phase: "recipient" }, T0);
    assert.ok(!a.busy && !b.busy && !c.busy);
    assert.equal(drafts.size, 3);
    assert.notEqual(composeKey(alice), composeKey(bob));
    assert.equal(drafts.lookup(alice, T0).draft, a.draft);
    assert.equal(drafts.ownerOf(b.draft.nonce), "1002");
    assert.equal(drafts.ownerOf("nobody"), null);
    // A tap is checked against the scope of who taps: another person's or topic's tap finds nothing of theirs
    a.draft.panelMessageId = 10;
    const tap = { nonce: a.draft.nonce, revision: a.draft.revision, messageId: 10 };
    assert.equal(verdict(drafts, alice, tap, T0, a.draft), "ok");
    assert.equal(verdict(drafts, bob, tap, T0), "stale");
    assert.equal(verdict(drafts, aliceElsewhere, tap, T0), "stale");
    // Another card, or an earlier revision, does nothing
    assert.equal(verdict(drafts, alice, { ...tap, messageId: 11 }, T0), "stale");
    assert.equal(verdict(drafts, alice, { ...tap, messageId: undefined }, T0), "stale");
    drafts.change(a.draft, T0, { phase: "body", phone: "+353830000001" });
    assert.equal(verdict(drafts, alice, tap, T0), "stale");
  });

  it("takes a confirmation once, before anything is awaited, and never lets a draft being sent be replaced or cancelled", () => {
    const drafts = registry();
    const opened = drafts.open(alice, { countryCode: "+353", phase: "confirm", phone: "+353830000001", content: "Hi" }, T0);
    assert.ok(!opened.busy);
    const draft = opened.draft;
    draft.panelMessageId = 10;
    const tap = { nonce: draft.nonce, revision: draft.revision, messageId: 10 };
    assert.deepEqual(drafts.consume(draft, T0 + 1), { phone: "+353830000001", content: "Hi" });
    assert.equal(drafts.consume(draft, T0 + 1), null, "taken once");
    assert.equal(verdict(drafts, alice, tap, T0 + 2), "busy");
    const again = drafts.open(alice, { countryCode: "+353", phase: "recipient" }, T0 + 2);
    assert.deepEqual([again.busy, again.draft], [true, draft]);
    drafts.dropChat("-1004");
    assert.equal(drafts.lookup(alice, T0 + DRAFT_TTL_MS * 4).draft, draft, "a draft being sent never expires or drops");
    // A failure for sure: back to its confirmation with a new revision, which needs a new tap
    drafts.reopen(draft, T0 + 3, { key: "c_failed", params: { reason: "x" } });
    assert.equal(draft.phase, "confirm");
    assert.deepEqual(draft.notice, { key: "c_failed", params: { reason: "x" } });
    assert.equal(verdict(drafts, alice, tap, T0 + 3), "stale");
    assert.deepEqual(drafts.consume(draft, T0 + 4), { phone: "+353830000001", content: "Hi" });
    drafts.close(draft, { kind: "sent", segments: 1 });
    assert.equal(drafts.lookup(alice, T0 + 5).draft, null);
    assert.equal(drafts.isLive(draft), false);
    drafts.reopen(draft, T0 + 6, { key: "c_failed" });
    assert.deepEqual(draft.ending, { kind: "sent", segments: 1 }, "a draft that is over stays over");
  });

  it("gives a confirmation two minutes and a draft fifteen, and replaces a draft only on a new start", () => {
    const drafts = registry();
    const opened = drafts.open(alice, { countryCode: "+353", phase: "confirm", phone: "+353830000001", content: "Hi" }, T0);
    assert.ok(!opened.busy);
    const draft = opened.draft;
    assert.equal(drafts.consume(draft, T0 + CONFIRM_TTL_MS + 1), null);
    drafts.change(draft, T0 + CONFIRM_TTL_MS + 1, { notice: { key: "c_confirm_expired" } });
    assert.ok(drafts.consume(draft, T0 + CONFIRM_TTL_MS * 2));
    drafts.close(draft, { kind: "unknown" });

    const first = drafts.open(alice, { countryCode: "", phase: "recipient" }, T0);
    assert.ok(!first.busy);
    assert.equal(drafts.consume(first.draft, T0), null, "nothing to send before the confirmation");
    const second = drafts.open(alice, { countryCode: "", phase: "body", phone: "+353830000002" }, T0);
    assert.ok(!second.busy);
    assert.equal(second.replaced, first.draft);
    assert.deepEqual(first.draft.ending, { kind: "replaced" });
    const later = drafts.lookup(alice, T0 + DRAFT_TTL_MS + 1);
    assert.deepEqual([later.draft, later.expired, later.expired?.ending], [null, second.draft, { kind: "expired" }]);
    second.draft.panelMessageId = 5;
    assert.equal(verdict(drafts, alice, { nonce: second.draft.nonce, revision: second.draft.revision, messageId: 5 }, T0 + DRAFT_TTL_MS + 2), "stale", "gone");
    const third = drafts.open(alice, { countryCode: "", phase: "recipient" }, T0);
    assert.ok(!third.busy);
    third.draft.panelMessageId = 6;
    // The tap that finds its draft out of time hands the draft back, so its card can say so
    assert.deepEqual(drafts.checkTap(alice, { nonce: third.draft.nonce, revision: 1, messageId: 6 }, T0 + DRAFT_TTL_MS + 1), { refusal: "expired", ended: third.draft });
    const fourth = drafts.open(alice, { countryCode: "", phase: "recipient" }, T0);
    assert.ok(!fourth.busy);
    assert.deepEqual(drafts.checkTap(alice, { nonce: "another-card-0000", revision: 1, messageId: 6 }, T0 + DRAFT_TTL_MS + 1), { refusal: "stale", ended: fourth.draft });
  });

  it("clears what a change leaves behind, and keeps at most 200 drafts, never one being sent", () => {
    const drafts = registry();
    const opened = drafts.open(alice, { countryCode: "+353", phase: "recipient" }, T0);
    assert.ok(!opened.busy);
    const draft = opened.draft;
    draft.picks = [{ name: "A", phone: "+353830000001" }];
    draft.countryOpen = true;
    draft.notice = { key: "c_no_contact" };
    draft.promptMessageId = 9;
    drafts.change(draft, T0, { countryCode: "+44" });
    assert.deepEqual([draft.picks, draft.countryOpen, draft.notice, draft.promptMessageId, draft.countryCode, draft.revision], [[], false, null, null, "+44", 2]);

    const sending = drafts.open({ chatId: "1", topic: null, actorId: "1" }, { countryCode: "", phase: "confirm", phone: "+353830000001", content: "x" }, T0);
    assert.ok(!sending.busy);
    assert.ok(drafts.consume(sending.draft, T0));
    for (let i = 0; i < 205; i += 1) drafts.open({ chatId: String(1000 + i), topic: null, actorId: "u" }, { countryCode: "", phase: "recipient" }, T0);
    assert.equal(drafts.size, 200);
    assert.equal(drafts.lookup({ chatId: "1", topic: null, actorId: "1" }, T0).draft, sending.draft);
    assert.deepEqual(draft.ending, { kind: "expired" }, "the oldest went first");
  });

  it("writes buttons within Telegram's 64 bytes and reads back only its own", () => {
    const drafts = registry();
    const opened = drafts.open(alice, { countryCode: "+1268", phase: "recipient" }, T0);
    assert.ok(!opened.busy);
    const data = composeCallback(opened.draft, "ccs", "+1268");
    assert.equal(data, "cs:nonce00000000001.1:ccs:+1268");
    assert.ok(Buffer.byteLength(data) <= 64);
    assert.deepEqual(parseComposeCallback(data.slice(3)), { nonce: "nonce00000000001", revision: 1, op: "ccs", arg: "+1268" });
    assert.deepEqual(parseComposeCallback("nonce00000000001.12:send"), { nonce: "nonce00000000001", revision: 12, op: "send", arg: null });
    for (const bad of ["", "short.1:send", "nonce00000000001.x:send", "nonce00000000001.1:SEND", "nonce00000000001.1:send:<b>", "nonce00000000001.1:send:+1:2"]) {
      assert.equal(parseComposeCallback(bad), null, bad);
    }
    // Real nonces are 16 URL-safe characters
    const real = new ComposeRegistry().open(alice, { countryCode: "", phase: "recipient" }, T0);
    assert.match(real.draft.nonce, /^[A-Za-z0-9_-]{16}$/);
  });
});
