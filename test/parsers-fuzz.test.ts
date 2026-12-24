import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ucs2Hex, textOfUcs2Hex } from "../src/drivers/sms.ts";
import { parseCfun, parseCgdcont, parseCops, parseCopsScan, parseOperatorName, parseSimPin } from "../src/protocols/at/common.ts";
import { parseFibocomAct, parseFibocomActForm, parseFibocomCaInfo, parseFibocomCcInfo, parseFibocomCellLock, parseFibocomSupported, parseFibocomTemp, parseFm350Temp } from "../src/protocols/at/fibocom.ts";
import {
  parseLteLineCellLock,
  parseQcfgLteBands,
  parseQcfgMode,
  parseQuectelCaInfo,
  parseQuectelCsi,
  parseQuectelDataCounter,
  parseQuectelLteCellLock,
  parseQuectelNeighbours,
  parseQuectelRsrp,
  parseQuectelRsrpByRat,
  parseQuectelServingCell,
  parseQuectelTemp,
  parseQuectelTempSensors,
  parseUnisocBands,
  parseUnisocCellLock,
  parseUnisocOptions,
  unisocModeOf,
} from "../src/protocols/at/quectel.ts";
import { parseCmglPdus, parseCpms } from "../src/protocols/at/sms.ts";
import {
  parseCaBandBanner,
  parseCaScellInfoXml,
  parseHostInfoJsonList,
  parseHostListXml,
  parseMcsEntries,
  parseNeighborCellsXml,
  parseNumberWithUnit,
  parseSecondaryCellsXml,
  parseTxPowerMetrics,
  summarizeTopologyJson,
  wcdmaSignal,
} from "../src/protocols/hilink/parsers.ts";
import { getXmlBlocks, getXmlTag, getXmlTextPreserve, parseXmlError, xmlToFlatRecord } from "../src/protocols/hilink/xml.ts";
import { SmsPduError, decodeSmsPdu, encodeSmsSubmit, gsm7Text, tpduLength } from "../src/sms/pdu.ts";

/**
 * Router answers the parsers were never shown: firmware updates and other models answer in ways no fixture holds.
 * Each parser must return (or, where its contract says so, throw its own error) on any input, never throw anything
 * else and never take long. Inputs come from a seeded generator, so a failure names the seed and the input that
 * reproduces it; FUZZ_SEED=<n> explores other seeds, FUZZ_RUNS=<n> runs more inputs.
 */

const SEED = Number(process.env["FUZZ_SEED"] ?? 20261130);
const RUNS = Number(process.env["FUZZ_RUNS"] ?? 1500);
/** A call slower than this is a hang in the making (backtracking regex, a loop that does not advance). */
const SLOW_MS = 250;

/** mulberry32: small, fast and the same on every Node. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `runs` strings of up to `maxParts` parts picked from `parts`, with now and then a random character. */
function* inputs(seed: number, parts: ReadonlyArray<string>, maxParts = 60, runs = RUNS): Generator<string> {
  const rnd = random(seed);
  for (let i = 0; i < runs; i++) {
    let out = "";
    const length = Math.floor(rnd() * maxParts);
    for (let j = 0; j < length; j++) {
      out += rnd() < 0.08 ? String.fromCharCode(Math.floor(rnd() * 0x3000)) : (parts[Math.floor(rnd() * parts.length)] ?? "");
    }
    yield out;
  }
}

function hexOf(rnd: () => number, bytes: number): string {
  let out = "";
  for (let i = 0; i < bytes; i++) out += Math.floor(rnd() * 256).toString(16).padStart(2, "0").toUpperCase();
  return out;
}

/** Run `call` on every input; a failure says which seed and input, and whether it threw or hung. */
function survives(seed: number, all: Iterable<string>, call: (input: string) => void, allowed?: (err: unknown) => boolean): void {
  let n = 0;
  for (const input of all) {
    const started = performance.now();
    try {
      call(input);
    } catch (err) {
      if (!allowed?.(err)) assert.fail(`seed ${seed}, input ${n} ${JSON.stringify(input)}: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
    }
    const took = performance.now() - started;
    assert.ok(took < SLOW_MS, `seed ${seed}, input ${n} ${JSON.stringify(input)} took ${took.toFixed(0)} ms`);
    n += 1;
  }
}

const XML_PARTS = [
  "<", ">", "</", "/>", "<?xml version=\"1.0\" encoding=\"UTF-8\"?>", "response", "error", "code", "message", "Message",
  "Messages", "Index", "Phone", "Content", "Date", "Count", "Host", "Hosts", "MacAddress", "HostName", "Active", "Frequency",
  "cell", "cell_id", "pci", "rsrp", "rsrq", "sinr", "band", "scc", "ccInfo", "ID", "&amp;", "&lt;", "&#x", "&#", ";", "]]>",
  "<![CDATA[", "\u0000", "é", "中", " ", "\n", "\t", "=", "\"", "'", "-", ".", "dBm", "dB", "MHz", "100", "-85", "3", "0",
  "B3", "N78", "@", "+", "(", ")", "[", "]", "{", "}", ":", ",",
];

const AT_PARTS = [
  "\r\n", "\n", "OK", "ERROR", "+CME ERROR: ", "+CMS ERROR: ", "+QENG: ", "\"servingcell\"", "\"neighbourcell intra\"",
  "\"neighbourcell inter\"", "\"LTE\"", "\"NR5G-SA\"", "\"NR5G-NSA\"", "\"WCDMA\"", "\"NOCONN\"", "\"CONNECT\"", "\"FDD\"",
  "\"TDD\"", "+QCAINFO: ", "\"PCC\"", "\"SCC\"", "\"LTE BAND 3\"", "\"NR5G BAND 78\"", "+QRSRP: ", "+QTEMP: ", "\"cpu0-a7-usr\"",
  "+QGDCNT: ", "+QGDNRCNT: ", "+QNWLOCK: ", "\"common/4g\"", "+QCSI: ", "\"lte_csi\"", "\"nr5g_csi\"", "+GTCAINFO: ", "+GTCCINFO: ",
  "+GTACT: ", "+GTACT: (", "),(", "5078", "+MTSM: ", "+GTSENRDTEMP: ", "+QCFG: ", "\"band\"", "\"nwscanmode\"", "+GTCELLLOCK: 1,", "+QNWPREFCFG: ", "\"lte_band\"", "\"nr5g_band\"", "0x4", "9EB10",
  "+CFUN: ", "+CPIN: ", "READY", "SIM PIN", "SIM PUK", "+QPINC: ", "\"SC\"", "+CGDCONT: ", "\"IP\"", "\"IPV4V6\"",
  "\"internet\"", "+COPS: ", "(", ")", "\"Carrier-Lab\"", "\"27201\"", "+CPMS: ", "\"ME\"", "\"SM\"", "+CMGL: ", ",", ",,", "\"",
  "-", "0", "1", "2", "3", "7", "13", "142", "1850", "650000", "-85", "-140", "255", "65535", "4294967296", "99999999999999999999",
  "FFFFFFFF", "0791", "A", " ", ":", ";", "\u0000", "é",
];

const JSON_PARTS = ["{", "}", "[", "]", ",", ":", "\"", "\"HostInfo\"", "\"MacAddress\"", "\"HostName\"", "\"Active\"", "\"Frequency\"",
  "\"Nodes\"", "\"Children\"", "\"Type\"", "true", "false", "null", "0", "-1", "1e999", "\"02:00:5E:10:00:01\"", "\"5GHz\"", " ", "\\", "\\u"];

describe("parsers on router answers they were never shown", () => {
  it("reads HiLink XML without throwing or hanging", () => {
    survives(SEED, inputs(SEED, XML_PARTS), (xml) => {
      getXmlTag(xml, "code");
      getXmlTextPreserve(xml, "Content");
      getXmlBlocks(xml, "Message");
      xmlToFlatRecord(xml);
      parseXmlError(xml);
      parseCaScellInfoXml(xml);
      parseSecondaryCellsXml(xml);
      parseNeighborCellsXml(xml);
      parseHostListXml(xml, { wifiOnly: true });
      parseHostListXml(xml, { wifiOnly: false });
      wcdmaSignal(xml);
      parseNumberWithUnit(xml);
      parseCaBandBanner(xml);
      parseMcsEntries(xml);
      parseTxPowerMetrics(xml);
    });
  });

  it("reads the routers' JSON lists without throwing or hanging", () => {
    survives(SEED + 1, inputs(SEED + 1, JSON_PARTS), (json) => {
      parseHostInfoJsonList(json);
      summarizeTopologyJson(json);
    });
  });

  it("reads AT answers of every module family without throwing or hanging", () => {
    survives(SEED + 2, inputs(SEED + 2, AT_PARTS, 80), (text) => {
      parseCfun(text);
      parseSimPin(text, text);
      parseCgdcont(text);
      parseOperatorName(text);
      parseCops(text);
      parseCopsScan(text);
      parseFibocomAct(text);
      parseFibocomCaInfo(text);
      parseFibocomCcInfo(text);
      parseFibocomCcInfo(text, "FM350-GL");
      parseFibocomActForm(text);
      parseFibocomSupported(text);
      parseFibocomCellLock(text);
      parseQcfgMode(text);
      parseFibocomTemp(text);
      parseFm350Temp(text);
      parseQuectelServingCell(text);
      parseQuectelServingCell(text, "unisoc");
      parseQuectelCsi(text, "lte_csi");
      parseQuectelCsi(text, "nr5g_csi");
      parseQuectelTempSensors(text);
      parseQuectelCaInfo(text);
      parseQuectelCaInfo(text, "RM500U-CN");
      parseQuectelNeighbours(text);
      parseQuectelNeighbours(text, "unisoc");
      parseQuectelRsrp(text);
      parseQuectelRsrpByRat(text);
      unisocModeOf(text);
      parseUnisocBands(text, "lte_band");
      parseUnisocOptions(text, "nr5g_band");
      parseUnisocCellLock(text, "LTE");
      parseUnisocCellLock(text, "NR");
      parseQcfgLteBands(text);
      parseLteLineCellLock(text);
      parseQuectelTemp(text);
      parseQuectelDataCounter(text, "+QGDCNT:");
      parseQuectelDataCounter(text, "+QGDNRCNT:");
      parseQuectelLteCellLock(text);
      parseCpms(text);
      parseCmglPdus(text);
    });
  });

  it("decodes any PDU or refuses it with SmsPduError, and lists any CMGL answer", () => {
    const rnd = random(SEED + 3);
    // Real PDUs (one part and a long message's parts, in GSM 7-bit and UCS-2), then the same with a few bytes changed
    // and cut short, then bytes at random
    const valid = [
      ...encodeSmsSubmit("+353830000001", "Fixture message").pdus,
      ...encodeSmsSubmit("+353830000002", "長いメッセージ ".repeat(20)).pdus,
      ...encodeSmsSubmit("+447700900123", "x".repeat(400)).pdus,
    ];
    const pdus: string[] = [];
    for (let i = 0; i < RUNS; i++) {
      const base = valid[Math.floor(rnd() * valid.length)] ?? "";
      const chars = base.split("");
      for (let k = Math.floor(rnd() * 4); k >= 0; k--) chars[Math.floor(rnd() * chars.length)] = "0123456789ABCDEF"[Math.floor(rnd() * 16)] ?? "0";
      const mutated = chars.join("");
      const cut = rnd() < 0.3 ? mutated.slice(0, 2 * Math.floor((rnd() * mutated.length) / 2)) : mutated;
      pdus.push(cut, hexOf(rnd, Math.floor(rnd() * 180)));
    }
    survives(
      SEED + 3,
      pdus,
      (pdu) => {
        tpduLength(pdu);
        const decoded = decodeSmsPdu(pdu);
        assert.equal(typeof decoded.text, "string");
        assert.ok(decoded.kind === "deliver" || decoded.kind === "submit");
      },
      (err) => err instanceof SmsPduError
    );
    survives(SEED + 3, pdus, (pdu) => {
      assert.ok(Array.isArray(parseCmglPdus(`+CMGL: 1,1,,${pdu.length / 2 - 1}\r\n${pdu}\r\nOK\r\n`)));
    });
    for (const pdu of valid) assert.ok(decodeSmsPdu(pdu).text.length > 0, "the unchanged PDUs still decode");
  });

  it("decodes any GSM 7-bit septets and any UCS-2 hex, and UCS-2 text round-trips", () => {
    const rnd = random(SEED + 4);
    for (let i = 0; i < RUNS; i++) {
      const septets = Array.from({ length: Math.floor(rnd() * 200) }, () => Math.floor(rnd() * 128));
      assert.equal(typeof gsm7Text(septets), "string");
      const hex = hexOf(rnd, Math.floor(rnd() * 80)).slice(0, rnd() < 0.2 ? -1 : undefined);
      const text = textOfUcs2Hex(hex);
      assert.ok(text === null || typeof text === "string");
      // Any string without NUL or tab (which the router's own page drops) comes back as it was
      const sample = Array.from({ length: Math.floor(rnd() * 40) }, () => String.fromCodePoint(1 + Math.floor(rnd() * 0x1ffff))).join("").replace(/[\u0000\t]/g, "");
      assert.equal(textOfUcs2Hex(ucs2Hex(sample)), sample, `seed ${SEED + 4}, input ${i}`);
    }
  });
});
