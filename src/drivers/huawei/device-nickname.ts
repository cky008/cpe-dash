import { normalizeMac } from "../../access-state.ts";
import { CpeControlValidationError } from "../../control-error.ts";
import type { TerminalHostEntry } from "../../cpe-domain.ts";
import { settleCheck, type WriteCheck } from "../../device-access.ts";
import { type NicknameChange, type NicknameOption, type NicknameUpdate, validDeviceName } from "../../device-nickname.ts";
import type { EphemeralCpeSession } from "../../protocols/hilink/client.ts";
import { usableId, nicknameTargets, type NicknameTarget } from "../../protocols/hilink/host-identity.ts";
import { buildXmlRequest } from "../../protocols/hilink/xml.ts";
import { sanitizeFreeText } from "../../sanitize.ts";
import { versionedLan } from "./security-rules.ts";

const LIST = "/api/system/HostInfo", RENAME = "/api/lan/changedevicename";

export function buildNickname(id: string, name: string): string {
  if (!usableId(id) || !validDeviceName(name)) throw new CpeControlValidationError("Check the selected device and name.");
  return buildXmlRequest({ ID: id, ActualName: name });
}

function option(session: EphemeralCpeSession, scope: string, target: NicknameTarget): NicknameOption {
  return {
    revision: versionedLan(session, scope, { section: "deviceNickname", target }).revision,
    canRestore: !!target.actual && target.actual !== target.original && validDeviceName(target.original),
  };
}

export function offerNicknames(session: EphemeralCpeSession, scope: string, hosts: TerminalHostEntry[], body: string): void {
  const targets = nicknameTargets(body);
  for (const host of hosts) {
    const target = targets.get(normalizeMac(host.macAddress) ?? "");
    if (target) host.nickname = option(session, scope, target);
  }
}

/** Use the router's opaque row identity, not a row number or a client-supplied address.
 * The old name, original name, MAC and router observation all belong to the same selection. */
export async function renameHost(session: EphemeralCpeSession, scope: string, change: NicknameChange, check: WriteCheck): Promise<NicknameUpdate> {
  const hosts = nicknameTargets(await session.get(LIST));
  const target = [...hosts.values()].find(host => option(session, scope, host).revision === change.revision);
  if (!target) throw new CpeControlValidationError("Refresh the device list and select the device again.");
  const name = "nickname" in change ? change.nickname : target.original;
  if (!validDeviceName(name)) throw new CpeControlValidationError("This device has no usable original name.");
  if (name === (target.actual || target.original)) return { changed: false, verified: true };
  const xml = buildNickname(target.id, name);
  check.endpoints.push(RENAME);
  await session.postRaw(RENAME, xml);
  let live: NicknameTarget | undefined;
  try { live = nicknameTargets(await session.get(LIST)).get(target.macAddress); } catch { /* Accepted but unconfirmed. */ }
  if (!live || live.id !== target.id || live.original !== target.original) {
    settleCheck(check, null);
    return { changed: false, verified: false };
  }
  const verified = live.actual === name;
  settleCheck(check, verified);
  return {
    verified, changed: verified,
    ...(verified ? { patch: { displayName: sanitizeFreeText(live.actual), nickname: option(session, scope, live) } } : {}),
  };
}
