import { type CellularSettingsSnapshot, FIVE_G_MODES, type FiveGOption, type NetworkMode, fiveGModeOf, isFiveGOption } from "../../cellular.ts";
import { CpeControlValidationError } from "../../control-error.ts";
import { type WriteCheck, settleCheck } from "../../device-access.ts";
import type { EphemeralCpeSession } from "../../protocols/hilink/client.ts";
import { NETWORK_MODE_TIMEOUT_MS, getOrNull } from "../../protocols/hilink/generic-writes.ts";
import { getXmlBlocks, getXmlTag } from "../../protocols/hilink/xml.ts";
import { counterOf } from "../../protocols/values.ts";
import type { NetworkModeOutcome } from "../../router-contract.ts";
import { countValue } from "../../router-status.ts";
import { CpeAnswerFormatError, CpeApiError } from "../../session-errors.ts";

const MODE = "/api/net/net-mode";
const MODE_LIST = "/api/net/net-mode-list";
const DIAL = "/api/dialup/dial";
const PREFERRED = [
  { code: "00", mode: "auto" }, { code: "03", mode: "lte" }, { code: "08", mode: "nr_sa" },
] as const;

function offeredModes(xml: string | null): NetworkMode[] {
  if (!xml) return [];
  const codes = getXmlBlocks(getXmlBlocks(xml, "AccessList")[0] ?? "", "Access").map(s => s.trim());
  return PREFERRED.filter(({ code }) => codes.includes(code)).map(({ mode }) => mode);
}

function preferredMode(xml: string): NetworkMode | null {
  const reported = getXmlTag(xml, "NetworkMode")?.trim();
  return PREFERRED.find(({ code }) => code === reported)?.mode ?? null;
}

function readMask(xml: string, key: "NetworkBand" | "LTEBand"): string | null {
  const value = getXmlTag(xml, key)?.trim() ?? "";
  const pattern = key === "LTEBand" ? /^[\da-f]{1,32}$/i : /^[\da-f]{1,16}$/i;
  return pattern.test(value) ? value : null;
}

export async function h165ReadMode(session: EphemeralCpeSession): Promise<CellularSettingsSnapshot["networkMode"]> {
  const xml = await getOrNull(session, MODE);
  const options = offeredModes(await getOrNull(session, MODE_LIST));
  if (!xml && options.length === 0) return null;
  // The 5G mode, where the router reports one beside the mode: its page offers all three, in the automatic
  // mode only (4G only keeps a stale option; 5G only is SA), so it is the mode in use only then
  const current = xml ? preferredMode(xml) : null;
  const option = xml ? getXmlTag(xml, "networkOption")?.trim() : undefined;
  const fiveG = isFiveGOption(option)
    ? { fiveGMode: current === "auto" ? { current: fiveGModeOf(option), options: [...FIVE_G_MODES] } : { current: null, kept: fiveGModeOf(option), options: [...FIVE_G_MODES] } }
    : {};
  return { current, options, ...fiveG };
}

/** Monthly allowance, not a cut-off switch. The router gives the exact byte count separately from its display string. */
export async function h165ReadLimit(session: EphemeralCpeSession): Promise<CellularSettingsSnapshot["dataLimit"]> {
  const xml = await getOrNull(session, "/api/monitoring/start_date");
  if (!xml) return null;
  const flag = getXmlTag(xml, "SetMonthData")?.trim();
  const enabled = flag === "1" ? true : flag === "0" ? false : null;
  const size = counterOf(getXmlTag(xml, "trafficmaxlimit"));
  const bytes = size !== null && size > 0n && size <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(size) : null;
  const threshold = countValue(getXmlTag(xml, "MonthThreshold"), 100);
  const alertPercent = threshold === 0 ? null : threshold;
  return enabled === null && bytes === null && alertPercent === null ? null : { enabled, bytes, alertPercent };
}

/**
 * The ordinary mobile-network page changes the preferred network separately from the 5G preference
 * (`networkOption`: 0 NSA, 1 SA, 2 SA+NSA). `fiveGOption` sets it too (a change asked for, or the one
 * a rollback puts back); left out, it stays as read. 5G only (`nr_sa`) is always written as SA, as the
 * page does, whatever was asked (a rollback may put back an option the router kept beside it).
 */
export async function h165NetworkMode(session: EphemeralCpeSession, check: WriteCheck, mode: NetworkMode, fiveGOption?: FiveGOption): Promise<NetworkModeOutcome> {
  const options = offeredModes(await session.get(MODE_LIST));
  const target = PREFERRED.find(item => item.mode === mode);
  if (!target || !options.includes(mode)) throw new CpeControlValidationError(`This router offers no "${mode}" preferred network mode`);
  const before = await session.get(MODE);
  const networkBand = readMask(before, "NetworkBand");
  const lteBand = readMask(before, "LTEBand");
  const previousOption = getXmlTag(before, "networkOption")?.trim();
  if (networkBand === null || lteBand === null || !isFiveGOption(previousOption)) {
    throw new CpeAnswerFormatError("The router did not report both band masks and its 5G preference");
  }
  const previous = preferredMode(before);
  const option = mode === "nr_sa" ? "1" : fiveGOption ?? previousOption;
  const changed = previous !== mode || option !== previousOption;
  check.endpoints.push(MODE);
  let refusal: CpeApiError | null = null;
  try {
    await session.postXml(MODE, { NetworkMode: target.code, NetworkBand: networkBand, LTEBand: lteBand, networkOption: option }, NETWORK_MODE_TIMEOUT_MS);
  } catch (err) {
    if (!(err instanceof CpeApiError) || err.code !== "-1") throw err;
    if (!changed) throw err;
    refusal = err;
  }
  // The router can report -1 even as the modem changes networks. Only a settled read can confirm it.
  const read = async () => {
    const after = await session.get(MODE).catch(() => "");
    const actual = preferredMode(after);
    const afterOption = getXmlTag(after, "networkOption")?.trim();
    const afterNetwork = readMask(after, "NetworkBand");
    const afterLte = readMask(after, "LTEBand");
    const match = actual === null || !isFiveGOption(afterOption) || afterNetwork === null || afterLte === null
      ? null
      : actual === mode && afterOption === option
        && BigInt("0x" + afterNetwork) === BigInt("0x" + networkBand)
        && BigInt("0x" + afterLte) === BigInt("0x" + lteBand);
    return { match, actual, afterOption };
  };
  // The mode can arrive before the masks or the 5G preference. Re-read once, never repeat the write.
  let result = refusal ? null : await read();
  if (result?.match !== true) {
    await session.waitForRadio(15_000);
    result = await read();
  }
  if (refusal && result.match === false && result.actual === previous && result.afterOption === previousOption) throw refusal;
  settleCheck(check, result.match);
  // Choosing what it is in already cannot cut the connection, so nothing watches for it
  return { previous: changed ? previous : null, previous5gOption: previousOption, ...(changed ? {} : { unchanged: true as const }) };
}

export async function h165Reconnect(session: EphemeralCpeSession, check: WriteCheck): Promise<void> {
  check.endpoints.push(DIAL);
  await session.postXmlPair(DIAL, { Action: 0 }, { Action: 1 });
  check.readback = "pending";
}
