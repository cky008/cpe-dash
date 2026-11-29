import { CpeControlValidationError } from "../control-error.ts";
import { type Fields, numberLimit, oneOf, optionalString, queryLimit, queryValue, requiredString, stringArray } from "../input/fields.ts";
import { SMS_LIMITS } from "./limits.ts";
import type { SmsSyncMode } from "./service.ts";
import { MAX_SMS_RECIPIENTS } from "./submission.ts";
import type { SmsThreadFilter } from "./types.ts";

/**
 * The first layer of the check on the SMS fields, before anything is queued: types, lengths and list
 * sizes. The REST readers take a request's JSON body or its query string (`/api/sms/*`); the `…Tool`
 * readers are the agents' forms of the same operations, with the agents' own limits (`SMS_LIMITS`).
 * Each throws `CpeControlValidationError` (`400 VALIDATION_ERROR`). No Node built-ins: the static
 * demo checks its requests with the same readers.
 */

export const MAX_CONTENT_CHARS = 2000;

const THREAD_FILTERS: ReadonlyArray<SmsThreadFilter> = ["all", "unread", "otp"];
const SYNC_MODES: ReadonlyArray<SmsSyncMode> = ["full", "incremental"];

/** `GET /api/sms/threads?filter=&search=&limit=`. */
export function readThreadsQuery(query: Fields): { filter: SmsThreadFilter; search: string; limit: number } {
  const filter = queryValue(query, "filter") ?? "all";
  if (filter !== "all" && filter !== "unread" && filter !== "otp") {
    throw new CpeControlValidationError(`Unsupported filter "${filter}" (all | unread | otp)`);
  }
  return { filter, search: (queryValue(query, "search") ?? "").slice(0, 100), limit: queryLimit(queryValue(query, "limit"), { fallback: SMS_LIMITS.restThreads, max: SMS_LIMITS.restThreads }) };
}

/** `GET /api/sms/thread?key=` (or `?phone=`): a thread key or any spelling of the number. */
export function readThreadKeyQuery(query: Fields): string {
  const key = (queryValue(query, "key") ?? queryValue(query, "phone") ?? "").trim();
  if (!key || key.length > 64) throw new CpeControlValidationError('Query "key" (thread key or phone number) is required');
  return key;
}

/** `GET /api/sms/contacts?search=&limit=`. */
export function readContactsQuery(query: Fields): { search: string; limit: number } {
  return { search: (queryValue(query, "search") ?? "").slice(0, 100), limit: queryLimit(queryValue(query, "limit"), SMS_LIMITS.restContacts) };
}

/** `POST /api/sms/preview`: nothing is required, a preview of nothing is a preview. */
export function readPreview(body: Fields): { phone: string | undefined; content: string; countryCode: string | undefined } {
  return {
    phone: optionalString(body, "phone", 64),
    content: optionalString(body, "content", MAX_CONTENT_CHARS) ?? "",
    countryCode: optionalString(body, "countryCode", 5),
  };
}

/** `POST /api/sms/send`: `phone`, or `phones` (at most five), and the text. */
export function readSend(body: Fields): { phones: string[]; content: string; countryCode: string | undefined } {
  const phones = stringArray(body, "phones", { maxItems: MAX_SMS_RECIPIENTS }) ?? [requiredString(body, "phone", 64)];
  return { phones, content: requiredString(body, "content", MAX_CONTENT_CHARS), countryCode: optionalString(body, "countryCode", 5) };
}

/** `POST /api/sms/read`: messages by `uids`, or a whole thread by `threadKey`. */
export function readMarkRead(body: Fields): { uids: string[] | undefined; threadKey: string | undefined } {
  return { uids: stringArray(body, "uids", { maxItems: SMS_LIMITS.uidsPerRequest }), threadKey: optionalString(body, "threadKey", 64) };
}

/** `POST /api/sms/trash/restore`: the messages' `uids`. */
export function readUids(body: Fields): { uids: string[] } {
  return { uids: stringArray(body, "uids", { maxItems: SMS_LIMITS.uidsPerRequest }) ?? [] };
}

/** `POST /api/sms/delete`: the messages' `uids`, as many as one delete takes. */
export function readDeleteUids(body: Fields): { uids: string[] } {
  return { uids: stringArray(body, "uids", { maxItems: SMS_LIMITS.deletePerRequest }) ?? [] };
}

/** `POST /api/sms/trash/purge`: `{ all: true }`, or the `uids` to delete for good. */
export function readPurge(body: Fields): { all: true } | { uids: string[] } {
  if (body["all"] !== undefined && body["all"] !== true) throw new CpeControlValidationError('Field "all" must be true when given');
  return body["all"] === true ? { all: true } : { uids: stringArray(body, "uids", { maxItems: SMS_LIMITS.uidsPerRequest }) ?? [] };
}

/** `POST /api/sms/sync`: `full` (default) or `incremental`. */
export function readSyncMode(body: Fields): SmsSyncMode {
  return oneOf(body, "mode", SYNC_MODES, "full");
}

/** `POST /api/sms/contacts/upsert`. */
export function readContact(body: Fields): { phone: string; name: string; note: string | undefined } {
  return { phone: requiredString(body, "phone", 64), name: requiredString(body, "name", 256), note: optionalString(body, "note", 1024) };
}

/** `POST /api/sms/contacts/delete`: the contact's `id`. */
export function readContactId(body: Fields): string {
  return requiredString(body, "id", 64);
}

/** `POST /api/sms/contacts/import-vcf`: the text of a `.vcf` file. */
export function readVcard(body: Fields): string {
  return requiredString(body, "vcf", SMS_LIMITS.vcfBytes);
}

/** `list_sms_threads`: a filter, a search and how many (the agents' list is shorter than REST's). */
export function readThreadsTool(args: Fields): { filter: SmsThreadFilter; search: string | undefined; limit: number } {
  return { filter: oneOf(args, "filter", THREAD_FILTERS, "all"), search: optionalString(args, "search", 100), limit: numberLimit(args, "limit", SMS_LIMITS.mcpThreads) };
}

/** `get_sms_thread`: the thread and how many of its latest messages. */
export function readThreadTool(args: Fields): { threadKey: string; limit: number } {
  return { threadKey: requiredString(args, "threadKey", 64), limit: numberLimit(args, "limit", SMS_LIMITS.mcpThreadMessages) };
}

/** `search_contacts`. */
export function readContactsTool(args: Fields): { query: string; limit: number } {
  return { query: optionalString(args, "query", 100) ?? "", limit: numberLimit(args, "limit", SMS_LIMITS.mcpContacts) };
}

/** `preview_sms` and `send_sms`: one recipient (an agent never sends to several) and the text. */
export function readOneRecipientTool(args: Fields): { phone: string; content: string; countryCode: string | undefined } {
  return { phone: requiredString(args, "phone", 64), content: requiredString(args, "content", MAX_CONTENT_CHARS), countryCode: optionalString(args, "countryCode", 5) };
}

/** `mark_sms_read`: messages by `uids` (as many as an agent may mark at once), or a thread. */
export function readMarkReadTool(args: Fields): { uids: string[] | undefined; threadKey: string | undefined } {
  return { uids: stringArray(args, "uids", { maxItems: SMS_LIMITS.mcpReadPerCall }), threadKey: optionalString(args, "threadKey", 64) };
}

/** `delete_sms`: the messages (as many as an agent may delete at once), and whether unread ones may go. */
export function readDeleteTool(args: Fields): { uids: string[]; includeUnread: boolean } {
  const includeUnread = args["includeUnread"];
  if (includeUnread !== undefined && typeof includeUnread !== "boolean") throw new CpeControlValidationError('Field "includeUnread" must be a boolean');
  return { uids: stringArray(args, "uids", { maxItems: SMS_LIMITS.mcpDeletePerCall }) ?? [], includeUnread: includeUnread === true };
}
