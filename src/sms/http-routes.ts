import type {
  ApiErrorEnvelope,
  ContactDeleteResponse,
  ContactUpsertResponse,
  SmsContactsResponse,
  SmsCountriesResponse,
  SmsDeleteResponse,
  SmsForwardingResponse,
  SmsPreviewResponse,
  SmsPurgeResponse,
  SmsReadResponse,
  SmsRestoreResponse,
  SmsSendResponse,
  SmsStatusResponse,
  SmsSyncResponse,
  SmsThreadResponse,
  SmsThreadsResponse,
  SmsTrashResponse,
  VcardImportResponse,
} from "../api-contract.ts";
import { type AuditActor, currentActor, runAsActor } from "../audit-log.ts";
import { type OperationHandlers, type SmsRestOperation, restBinding, runOperation, smsOperation } from "../operations/registry.ts";
import { type AgentSmsReservation, AgentSmsRefusal } from "./agent-guard.ts";
import { neverSent } from "./mcp-tools.ts";
import { resolveRecipientPhone } from "./phone.ts";
import type { SmsService } from "./service.ts";

/**
 * Only the console (a cookie session) is the owner. A Bearer token, whoever holds it, sends under the
 * same recipient policy and hourly budget as MCP `send_sms`, and the contacts it files are agent-made.
 */
function byOwner(): boolean {
  return currentActor().channel === "web";
}

/** Minimal request surface the HTTP server hands to domain route modules. */
export interface ApiRouteContext {
  method: string;
  pathname: string;
  query: Readonly<Record<string, string>>;
  readJsonBody(maxBytes?: number): Promise<Record<string, unknown>>;
  sendJson(statusCode: number, body: unknown, headers?: Record<string, string>): void;
}

/**
 * `/api/sms/*` REST routes. GET routes read the encrypted mirror and contact book (no CPE session);
 * POST routes are mutations or explicit syncs and inherit the server's CSRF / Bearer guards. The
 * routes and their input checks are the operation registry's; this module writes their handlers.
 */
export class SmsHttpRoutes {
  readonly sms: SmsService;
  readonly #handlers: OperationHandlers<SmsRestOperation, ApiRouteContext, void>;

  constructor(sms: SmsService) {
    this.sms = sms;
    this.#handlers = this.#buildHandlers();
  }

  /**
   * Returns `false` for unknown routes so the server can answer `404 NOT_FOUND` (an unknown POST's body
   * is never read). `actor` is who the audit log names, set as the handler starts.
   */
  async handle(ctx: ApiRouteContext, actor: AuditActor = { channel: "system" }): Promise<boolean> {
    const op = smsOperation(ctx.method, ctx.pathname);
    if (op === null) return false;
    const rest = restBinding(op);
    const fields = rest.method === "GET" ? ctx.query : await ctx.readJsonBody(rest.maxBodyBytes);
    await runAsActor(actor, () => runOperation(this.#handlers, op, fields, ctx));
    return true;
  }

  #buildHandlers(): OperationHandlers<SmsRestOperation, ApiRouteContext, void> {
    const { sms } = this;
    return {
      smsStatus: (_input, ctx) => ctx.sendJson(200, { ok: true, status: sms.getStatus() } satisfies SmsStatusResponse),
      smsForwarding: (_input, ctx) => ctx.sendJson(200, { ok: true, forwarding: sms.forwarding.status() } satisfies SmsForwardingResponse),
      changeSmsForwarding: async (change, ctx) => ctx.sendJson(200, { ok: true, forwarding: await sms.forwarding.change(change) } satisfies SmsForwardingResponse),
      smsCountries: (_input, ctx) => ctx.sendJson(200, { ok: true, defaultCountryCode: sms.defaultCountryCode, countries: sms.countries() } satisfies SmsCountriesResponse),
      smsThreads: (query, ctx) => {
        const threads = sms.listThreads(query);
        ctx.sendJson(200, { ok: true, threads, status: sms.getStatus() } satisfies SmsThreadsResponse);
      },
      smsThread: (key, ctx) => ctx.sendJson(200, { ok: true, thread: sms.getThread(key) } satisfies SmsThreadResponse),
      contacts: ({ search, limit }, ctx) => {
        const contacts = sms.listContacts(search, limit);
        ctx.sendJson(200, { ok: true, total: sms.contacts.size, contacts } satisfies SmsContactsResponse);
      },
      smsTrash: (_input, ctx) => ctx.sendJson(200, { ok: true, messages: sms.listTrash(), trashDays: sms.trashDays } satisfies SmsTrashResponse),
      smsPreview: (request, ctx) => ctx.sendJson(200, { ok: true, preview: sms.previewSend(request) } satisfies SmsPreviewResponse),
      smsSync: async (mode, ctx) => {
        const summary = await sms.sync(mode, { priority: "normal" });
        ctx.sendJson(200, { ok: true, summary, status: sms.getStatus() } satisfies SmsSyncResponse);
      },
      smsSend: async (request, ctx) => {
        const owner = byOwner();
        let reservation: AgentSmsReservation | null = null;
        if (!owner) {
          const countryCode = request.countryCode ?? sms.defaultCountryCode;
          const phones = request.phones.map((raw) => {
            const r = resolveRecipientPhone(raw, countryCode);
            return r.ok ? r.phone : raw;
          });
          try {
            reservation = sms.agentGuard.admit([...new Set(phones)]);
          } catch (err) {
            if (!(err instanceof AgentSmsRefusal)) throw err;
            ctx.sendJson(err.statusCode, { ok: false, errorCode: err.code, message: err.message } satisfies ApiErrorEnvelope);
            return;
          }
        }
        let outcome: Awaited<ReturnType<SmsService["send"]>>;
        try {
          outcome = await sms.send({ ...request, source: owner ? "web" : "token" });
        } catch (err) {
          if (neverSent(err)) reservation?.refund();
          throw err;
        }
        if (!outcome.result.ok) {
          ctx.sendJson(502, {
            ok: false,
            errorCode: "SMS_SEND_FAILED",
            message: `The CPE reported a send failure (code ${outcome.result.failCode ?? "unknown"})`,
            result: outcome.result,
            resolvedPhones: outcome.resolvedPhones,
          } satisfies ApiErrorEnvelope);
          return;
        }
        ctx.sendJson(200, { ok: true, ...outcome } satisfies SmsSendResponse);
      },
      smsMarkRead: async (request, ctx) => ctx.sendJson(200, { ok: true, ...(await sms.markRead(request)) } satisfies SmsReadResponse),
      smsDelete: async (request, ctx) => ctx.sendJson(200, { ok: true, ...(await sms.deleteMessages(request)) } satisfies SmsDeleteResponse),
      smsRestore: async (request, ctx) => ctx.sendJson(200, { ok: true, ...(await sms.restoreMessages(request)) } satisfies SmsRestoreResponse),
      // A console session only (the server refuses tokens before this)
      smsPurge: (request, ctx) => ctx.sendJson(200, { ok: true, ...sms.purgeTrash(request) } satisfies SmsPurgeResponse),
      contactUpsert: (contact, ctx) =>
        ctx.sendJson(200, { ok: true, contact: sms.upsertContact(contact, { source: byOwner() ? "manual" : "mcp" }) } satisfies ContactUpsertResponse),
      contactDelete: (id, ctx) => ctx.sendJson(200, { ok: true, deleted: sms.removeContact(id) } satisfies ContactDeleteResponse),
      contactImport: (vcf, ctx) =>
        ctx.sendJson(200, { ok: true, summary: sms.importVcard(vcf, { source: byOwner() ? "owner" : "mcp" }) } satisfies VcardImportResponse),
    };
  }
}
