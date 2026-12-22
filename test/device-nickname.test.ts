import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readNickname, validDeviceName } from "../src/device-nickname.ts";
import { buildNickname } from "../src/drivers/huawei/device-nickname.ts";
import { nicknameRows, nicknameTargets } from "../src/protocols/hilink/host-identity.ts";
import { getXmlTag } from "../src/protocols/hilink/xml.ts";

const mac = "02:00:5E:10:00:09";
const revision = "a".repeat(64);
const row = { MACAddress: mac, ID: "unit.8.", HostName: "Example", ActualName: "Desk", Active: false };

describe("a name attached to one router host", () => {
  it("accepts local names within a UTF-8 byte limit and restores only by explicit request", () => {
    for (const nickname of ["台灯", "A & B", "Sample 1", "桌".repeat(10) + "AB", "🔈"]) {
      assert.deepEqual(readNickname({ revision, nickname }), { revision, nickname });
      assert.ok(validDeviceName(nickname));
    }
    assert.deepEqual(readNickname({ revision, restore: true }), { revision, restore: true });
    for (const resolve of ["router", "local"]) assert.deepEqual(readNickname({ revision, resolve }), { revision, resolve });
    for (const fields of [
      {}, { revision }, { revision, restore: false }, { revision, restore: "true" },
      { revision, resolve: "other" }, { revision, resolve: "router", nickname: "A" }, { revision, resolve: "local", restore: true },
      { nickname: "A" }, { nickname: "A", revision: "x".repeat(64) },
      { revision, nickname: "A", restore: true }, { revision, restore: true, nickname: "" },
      ...[null, 3, "", "  ", "\n", "A\u0001", "\u202Eexample", "\ud800", "<b>", "x".repeat(33), "桌".repeat(11), " Desk ", "\u200b"].map(nickname => ({ revision, nickname })),
    ]) assert.throws(() => readNickname(fields));
  });

  it("reads only unique addresses with opaque IDs, including offline clients", () => {
    const read = (...rows: unknown[]) => nicknameTargets(JSON.stringify(rows));
    assert.deepEqual(read(row).get(mac), { macAddress: mac, id: "unit.8.", original: "Example", actual: "Desk" });
    assert.equal(read(row, { ...row, ID: "unit.9.", MACAddress: mac.replaceAll(":", "-").toLowerCase() }).size, 0);
    assert.equal(read(row, { ...row, MACAddress: "02:00:5E:10:00:10" }).size, 0);
    assert.equal(read(row, { MACAddress: mac }).size, 0);
    assert.equal(read(row, { ID: row.ID }).size, 0);
    assert.equal(read(null, {}, row, "unknown").size, 1);
    assert.equal(read({ ...row, HostName: "" }).get(mac)?.original, "");
    assert.equal(read({ ...row, ActualName: "" }).get(mac)?.actual, "");
    for (const patch of [
      { MACAddress: "not-an-address" }, { ID: "x</ID>" }, { ID: 4 }, { ID: "" }, { ID: "x".repeat(129) },
      { ActualName: undefined }, { ActualName: ["x"] }, { HostName: {} },
    ]) assert.equal(read({ ...row, ...patch }).size, 0);
    for (const body of ["", "invalid", "[]", "{}", JSON.stringify([row]) + " ".repeat(512 * 1024)]) {
      assert.equal(nicknameTargets(body).size, 0);
    }
  });

  it("tells a list without records from records without an ID, and says nothing of an ambiguous one", () => {
    const { ID: _id, ...sameDevice } = row;
    const unnamed = { ...sameDevice, MACAddress: "02:00:5E:10:00:10" };
    // The same address twice is ambiguous, with one ID or two
    for (const [rows, said] of [[[row], "some"], [[unnamed, row], "some"], [[], "empty"], [[unnamed], "none"], [[row, row], null], [[sameDevice, row], null], [[{ ...row, ActualName: undefined }], null], [[null], null]] as const) {
      assert.equal(nicknameRows(JSON.stringify(rows)), said, JSON.stringify(rows));
    }
    for (const body of ["", "invalid", "{}", "<response></response>"]) assert.equal(nicknameRows(body), null);
  });

  it("writes only ID and ActualName in router order, escaping once", () => {
    const xml = buildNickname(row.ID, "书桌 & 音箱");
    assert.ok(xml.includes("<request><ID>unit.8.</ID><ActualName>书桌 &amp; 音箱</ActualName></request>"));
    assert.equal(getXmlTag(xml, "ActualName"), "书桌 & 音箱");
    assert.ok(!xml.includes(mac));
    assert.throws(() => buildNickname("", "Name"));
    assert.throws(() => buildNickname(row.ID, ""));
  });
});
