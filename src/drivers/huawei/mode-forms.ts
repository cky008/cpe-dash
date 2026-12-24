import type { CellularSettingsSnapshot, NetworkMode } from "../../cellular.ts";
import { CpeControlValidationError } from "../../control-error.ts";
import { type WriteCheck, settleCheck } from "../../device-access.ts";
import type { EphemeralCpeSession } from "../../protocols/hilink/client.ts";
import { NET_MODE_CONFIG, OPTION_MODES, genericNetworkMode, getOrNull, optionModeOf, optionModesOffered, readModeSettings } from "../../protocols/hilink/generic-writes.ts";
import { getXmlBlocks, getXmlTag } from "../../protocols/hilink/xml.ts";
import { type WrittenForm, formsInOrder, sendInForms, tookForm } from "../write-forms.ts";

/**
 * The network mode of a 5G HiLink router that reports `networkOption` and that nobody verified. Public
 * records name three written forms of `net/net-mode`, by model: two fields (H155-381), the mode with
 * both band masks (H122-373), and those with `networkOption` (a page of the H165-383). They go out in
 * turn until one reads back as asked. Never used on the H168-383 or the H165-383, whose own forms are known.
 */

const NET_MODE = "/api/net/net-mode";
const NET_MODE_LIST = "/api/net/net-mode-list";
/** The name this write's form is remembered by. */
const KIND = "net-mode";
/** Read at once, then three more times 5 s apart: 15 s showed the change on an H165-383, and four rounds stay near a minute. */
const SETTLE_MS = 5_000;
const SETTLE_READS = 4;
/** A form that gets no answer in this time is read back all the same. */
const FORM_TIMEOUT_MS = 30_000;
/**
 * What the two minutes a network mode write's session has leave for the forms and the write-back. A
 * form that got no answer takes 45 s with its reads, so a second one goes out only after a quicker first.
 */
const FORMS_WITHIN_MS = 100_000;

type FormName = "option" | "bands" | "bands-option";
type ModeEntry = (typeof OPTION_MODES)[number];

/** The modes `net-mode-list` stands for on such a router, where its page's own list is missing. */
const ACCESS_MODES: ReadonlyArray<{ code: string; mode: NetworkMode }> = [
  { code: "00", mode: "auto" },
  { code: "08", mode: "nr_sa" },
  { code: "03", mode: "lte" },
];

const accessCodes = (modeList: string | null): Set<string> =>
  new Set(modeList === null ? [] : getXmlBlocks(getXmlBlocks(modeList, "AccessList")[0] ?? "", "Access").map((code) => code.trim()));

const tagOf = (xml: string, tag: string): string => getXmlTag(xml, tag)?.trim() ?? "";
const modeOf = (xml: string): NetworkMode | null => (tagOf(xml, "NetworkMode") === "08" ? "nr_sa" : optionModeOf(xml));
/** The option that counts in the mode the router is in; the other one may hold an old value. */
const optionTag = (xml: string): "LTEBandOption" | "networkOption" => (tagOf(xml, "NetworkMode") === "03" ? "LTEBandOption" : "networkOption");

/** `readModeSettings`, with the choices from `net-mode-list` where the router's page names none. */
export async function unverifiedModeSettings(session: EphemeralCpeSession): Promise<CellularSettingsSnapshot["networkMode"]> {
  return await readModeSettings(session, async (netMode) => {
    const listed = optionModesOffered(await getOrNull(session, NET_MODE_CONFIG));
    if (listed.length > 0) return { current: modeOf(netMode), options: listed };
    const access = accessCodes(await getOrNull(session, NET_MODE_LIST));
    return { current: modeOf(netMode), options: ACCESS_MODES.filter(({ code }) => access.has(code)).map(({ mode }) => mode) };
  });
}

/** `genericNetworkMode` on a router nobody verified: one that reports `networkOption` is tried with each form on record. */
export function unverifiedNetworkMode(session: EphemeralCpeSession, check: WriteCheck, mode: NetworkMode, model: string | null | undefined): Promise<NetworkMode | null> {
  return genericNetworkMode(session, check, mode, async (before, modeList) => {
    const offered = optionModesOffered(await getOrNull(session, NET_MODE_CONFIG));
    const access = accessCodes(modeList);
    const entry = OPTION_MODES.find((o) => o.mode === mode);
    // Without the page's list, 5G only is the access code 08; a mode to go back to counts by its own code
    const code = offered.includes(mode) ? entry?.networkMode : mode === "nr_sa" && access.has("08") ? "08" : entry && access.has(entry.networkMode) ? entry.networkMode : undefined;
    if (!entry || (offered.length > 0 && !offered.includes(mode)) || code === undefined) {
      const names = offered.length > 0 ? offered : ACCESS_MODES.filter((m) => access.has(m.code)).map((m) => m.mode);
      throw new CpeControlValidationError(`This router offers no "${mode}" network mode (it offers ${names.join(", ") || "none FengSui can read"})`);
    }
    check.endpoints.push(NET_MODE);
    const forms = modeForms(session, before, entry, code, model);
    const result = await sendInForms<string, FormName>({
      endpoint: NET_MODE,
      check,
      forms: formsInOrder(check, KIND, forms),
      read: () => session.get(NET_MODE).catch(() => null),
      unchanged: (xml) => sameSetting(xml, before),
      unclear: (xml) => tagOf(xml, "NetworkMode") === "" || (tagOf(xml, "NetworkMode") !== "08" && tagOf(xml, optionTag(xml)) === ""),
      restore: restoreOf(session, before, forms[0]?.name),
      onForm: tookForm(check, KIND),
      settle: { reads: SETTLE_READS, pause: () => session.waitForRadio(SETTLE_MS) },
      withinMs: FORMS_WITHIN_MS,
    });
    settleCheck(check, result.took);
    return modeOf(before);
  });
}

/** Both band masks as the router reported them, for the forms that send them back; `null` when one cannot be read. */
function masksOf(xml: string): { NetworkBand: string; LTEBand: string } | null {
  const [NetworkBand, LTEBand] = [tagOf(xml, "NetworkBand"), tagOf(xml, "LTEBand")];
  return /^[0-9A-Fa-f]{1,16}$/.test(NetworkBand) && /^[0-9A-Fa-f]{1,32}$/.test(LTEBand) ? { NetworkBand, LTEBand } : null;
}

function modeForms(session: EphemeralCpeSession, before: string, entry: ModeEntry, code: string, model: string | null | undefined): Array<WrittenForm<string, FormName>> {
  const form = (name: FormName, fields: Record<string, string>): WrittenForm<string, FormName> => ({
    name,
    send: () => session.postXml(NET_MODE, fields, FORM_TIMEOUT_MS),
    took: (xml) => modeOf(xml) === entry.mode,
  });
  const option = form("option", { NetworkMode: code, [entry.tag]: entry.value });
  const masks = masksOf(before);
  if (!masks || tagOf(before, "NetworkMode") === "") return [option];
  // These two leave an option they do not carry as it is: only where it already says the mode asked for
  const kept = tagOf(before, entry.tag);
  const lte = entry.tag === "LTEBandOption";
  const fits = kept === entry.value || code === "08" || (lte && kept === "" && entry.value === "0");
  const bands = fits ? [form("bands", { NetworkMode: code, ...masks })] : [];
  const both = lte ? (fits ? [form("bands-option", { NetworkMode: code, ...masks, networkOption: tagOf(before, "networkOption") })] : []) : [form("bands-option", { NetworkMode: code, ...masks, networkOption: entry.value })];
  return /^H122-/i.test(model ?? "") ? [...bands, option, ...both] : [option, ...bands, ...both];
}

const sameMask = (a: string, b: string): boolean => a.replace(/^0+/, "").toLowerCase() === b.replace(/^0+/, "").toLowerCase();

function sameSetting(now: string, before: string): boolean {
  return (
    tagOf(now, "NetworkMode") === tagOf(before, "NetworkMode") &&
    tagOf(now, optionTag(before)) === tagOf(before, optionTag(before)) &&
    sameMask(tagOf(now, "NetworkBand"), tagOf(before, "NetworkBand")) &&
    sameMask(tagOf(now, "LTEBand"), tagOf(before, "LTEBand"))
  );
}

/** Put the mode from before back, in the form that comes first on this model. */
function restoreOf(session: EphemeralCpeSession, before: string, first: FormName | undefined): (() => Promise<unknown>) | null {
  const NetworkMode = tagOf(before, "NetworkMode");
  const tag = optionTag(before);
  const value = tagOf(before, tag);
  const masks = masksOf(before);
  if (!/^\d{2,8}$/.test(NetworkMode)) return null;
  if (first === "bands" && masks) return () => session.postXml(NET_MODE, { NetworkMode, ...masks }, FORM_TIMEOUT_MS);
  return /^\d{1,2}$/.test(value) ? () => session.postXml(NET_MODE, { NetworkMode, [tag]: value }, FORM_TIMEOUT_MS) : null;
}
