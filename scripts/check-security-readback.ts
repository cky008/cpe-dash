/**
 * An offline check of ONE change and its restoration. Reads a HAR on stdin. No network,
 * file writes, request bodies, headers, cookie inspection or output derived from device values.
 */
import { pathToFileURL } from "node:url";
import { nicknameTargets, type NicknameTarget } from "../src/protocols/hilink/host-identity.ts";
import { VIRTUAL_SERVERS, parseForwards } from "../src/protocols/hilink/port-forwarding.ts";
import { DOMAIN_FILTERS, IP_FILTERS, parseDomainRules, parseIpRules } from "../src/protocols/hilink/network-rules.ts";
import { sameReservations } from "../src/lan-settings.ts";
import { SIP_ALG, parseSip, RESERVATIONS, parseReservations } from "../src/protocols/hilink/lan-settings.ts";
import { sameFirewallTable } from "../src/access-plan.ts";
import { FIREWALL_FILTER, parseFirewallMacFilter } from "../src/protocols/hilink/access-control.ts";
import { getXmlTag } from "../src/protocols/hilink/xml.ts";

type Fields = Record<string, unknown>;
const fields = (x: unknown): Fields => x && typeof x === "object" && !Array.isArray(x) ? x as Fields : {};
const MAX_INPUT = 96 * 1024 * 1024;

function threeReads(har: unknown, path: string, writePath = path, project: (text: string) => string | null = text => text): [string, string, string] | null {
  const entries = fields(fields(har)["log"])["entries"];
  if (!Array.isArray(entries)) return null;
  const reads: string[] = [];
  let phase = 0;
  let origin = "";
  for (const raw of entries) {
    const entry = fields(raw);
    const request = fields(entry["request"]);
    const url = request["url"];
    if (typeof url !== "string" || !URL.canParse(url)) continue;
    const target = new URL(url);
    if (origin && target.origin === origin && target.pathname.startsWith("/api/user/") &&
        /\/(?:logout|login|authentication_login)$/.test(target.pathname) && !reads[2]) return null;
    if (target.pathname !== path && target.pathname !== writePath) continue;
    origin ||= target.origin;
    const response = fields(entry["response"]);
    if (target.origin !== origin || response["status"] !== 200) return null;
    const content = fields(response["content"]);
    const text = content["text"];
    if (typeof text !== "string" || text.length > 1024 * 1024) return null;
    const xml = content["encoding"] === "base64" ? Buffer.from(text, "base64").toString("utf8") : text;
    if (request["method"] === "GET" && target.pathname === path) {
      const reading = project(xml);
      if (!reading || (reads[phase] && reads[phase] !== reading)) return null;
      reads[phase] = reading;
    } else if (request["method"] === "POST" && target.pathname === writePath) {
      if (!reads[phase] || phase === 2 || getXmlTag(xml, "response") !== "OK") return null;
      phase++;
    } else return null;
  }
  return reads[0] && reads[1] && reads[2] ? [reads[0], reads[1], reads[2]] : null;
}

function compare<T>(har: unknown, path: string, parse: (xml: string) => T | null, same: (a: T, b: T) => boolean) {
  const raw = threeReads(har, path);
  if (!raw) return null;
  const [before, after, restored] = raw.map(xml => parse(xml));
  if (!before || !after || !restored) return null;
  return { changed: !same(before, after), restored: same(before, restored) };
}

/** HostInfo changes continuously. Compare only the identities and names from complete lists. */
function reviewNames(har: unknown) {
  const reads = threeReads(har, "/api/system/HostInfo", "/api/lan/changedevicename", text => {
    const targets = nicknameTargets(text);
    if (!targets.size || targets.size !== (JSON.parse(text) as unknown[]).length) return null;
    return JSON.stringify([...targets.values()].sort((a, b) => a.macAddress.localeCompare(b.macAddress)));
  });
  if (!reads) return null;
  const [before, after, restored] = reads;
  const old = JSON.parse(before) as NicknameTarget[];
  const edited = JSON.parse(after) as NicknameTarget[];
  const sameDevices = old.length === edited.length && old.every((host, i) =>
    host.id === edited[i]?.id && host.macAddress === edited[i]?.macAddress && host.original === edited[i]?.original);
  if (!sameDevices || old.filter((host, i) => host.actual !== edited[i]?.actual).length > 1) return null;
  return { changed: before !== after, restored: before === restored };
}

export function reviewSecurityCapture(item: string, har: unknown) {
  if (item === "nickname") return reviewNames(har);
  if (item === "domain-deny") return compare(har, DOMAIN_FILTERS.deny, xml => parseDomainRules(xml, "deny", true), (a, b) => JSON.stringify(a) === JSON.stringify(b));
  if (item === "sip") return compare(har, SIP_ALG, parseSip, (a, b) => a.enabled === b.enabled && a.port === b.port);
  if (item === "port-forward") return compare(har, VIRTUAL_SERVERS, parseForwards, (a, b) => JSON.stringify(a) === JSON.stringify(b));
  if (item === "ip-deny") return compare(har, IP_FILTERS.deny, xml => parseIpRules(xml, "deny"), (a, b) => JSON.stringify(a) === JSON.stringify(b));
  if (item === "dhcp") return compare(har, RESERVATIONS, parseReservations, sameReservations);
  if (item === "firewall-mac") return compare(har, FIREWALL_FILTER, parseFirewallMacFilter, sameFirewallTable);
  return null;
}

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const block = Buffer.from(chunk as Uint8Array);
    size += block.length;
    if (size > MAX_INPUT) throw new Error();
    chunks.push(block);
  }
  const result = reviewSecurityCapture(process.argv[2] ?? "", JSON.parse(Buffer.concat(chunks).toString("utf8")));
  if (!result) throw new Error();
  console.log(JSON.stringify(result));
  if (!result.changed || !result.restored) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(() => {
    console.error("Could not verify a single complete change and restoration. Check the original settings locally.");
    process.exitCode = 1;
  });
}
