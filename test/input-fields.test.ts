import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { numberLimit, oneOf, optionalString, queryLimit, requiredString, stringArray } from "../src/input/fields.ts";
import { operationInput } from "../src/operations/registry.ts";
import { SMS_LIMITS } from "../src/sms/limits.ts";

/**
 * One set of field checks for every entrance (src/input/fields.ts): the same words for the same
 * mistake, whether it came over REST, from an agent or in the demo; and one place for the SMS
 * limits (src/sms/limits.ts), so no layer lets through what the next one refuses.
 */


const uids = (n: number) => Array.from({ length: n }, (_, i) => `u${i}`);

describe("the shared field checks", () => {
  it("refuse a mistake in one wording, and take null as left out", () => {
    assert.equal(optionalString({ a: null }, "a", 5), undefined);
    assert.equal(optionalString({}, "a", 5), undefined);
    assert.throws(() => optionalString({ a: 1 }, "a", 5), /^CpeControlValidationError: Field "a" must be a string$/);
    assert.throws(() => optionalString({ a: "abcdef" }, "a", 5), /Field "a" exceeds 5 characters/);
    assert.throws(() => requiredString({ a: "  " }, "a", 5), /Field "a" is required/);
    assert.equal(requiredString({ a: "ab" }, "a", 5), "ab");
    assert.deepEqual(stringArray({ a: ["x"] }, "a", { maxItems: 1 }), ["x"]);
    assert.throws(() => stringArray({ a: ["x", "y"] }, "a", { maxItems: 1 }), /Field "a" accepts at most 1 items/);
    assert.throws(() => stringArray({ a: [1] }, "a", { maxItems: 1 }), /Field "a" must be an array of strings/);
    assert.throws(() => stringArray({ a: ["x".repeat(129)] }, "a", { maxItems: 1 }), /must be an array of strings/, "an item longer than a uid or a MAC");
    assert.equal(oneOf({}, "m", ["x", "y"], "x"), "x");
    assert.throws(() => oneOf({}, "m", ["x", "y"]), /Field "m" is required/);
    assert.throws(() => oneOf({ m: "z" }, "m", ["x", "y"], "x"), /Field "m" must be one of x, y/);
    assert.equal(numberLimit({ limit: 7.9 }, "limit", { fallback: 3, max: 5 }), 5);
    assert.equal(numberLimit({ limit: 0 }, "limit", { fallback: 3, max: 5 }), 1);
    assert.equal(numberLimit({}, "limit", { fallback: 3, max: 5 }), 3);
    assert.throws(() => numberLimit({ limit: "4" }, "limit", { fallback: 3, max: 5 }), /Field "limit" must be a number/);
    assert.equal(queryLimit("9", { fallback: 3, max: 5 }), 5);
    assert.throws(() => queryLimit("4x", { fallback: 3, max: 5 }), /Invalid limit "4x"/);
  });
});

describe("one limit for the same list, whichever layer checks it", () => {
  it("refuses a REST delete of more messages than the service deletes, at the first check", () => {
    assert.deepEqual(operationInput("smsDelete", { uids: uids(SMS_LIMITS.deletePerRequest) }), { uids: uids(SMS_LIMITS.deletePerRequest) });
    assert.throws(() => operationInput("smsDelete", { uids: uids(SMS_LIMITS.deletePerRequest + 1) }), /Field "uids" accepts at most 50 items/);
    // Restoring and deleting for good still take the larger batch
    assert.equal(operationInput("smsRestore", { uids: uids(SMS_LIMITS.uidsPerRequest) }).uids.length, SMS_LIMITS.uidsPerRequest);
    assert.throws(() => operationInput("smsRestore", { uids: uids(SMS_LIMITS.uidsPerRequest + 1) }), /accepts at most 200 items/);
  });
});
