import type { TokenPermission } from "../console-policy.ts";
import { CpeControlValidationError } from "../cpe-domain.ts";
import {
  McpCall,
  type McpResourceDescriptor,
  McpToolError,
  type McpToolDefinition,
  type McpToolProvider,
} from "../mcp-tool-provider.ts";
import { SMS_UNTRUSTED_NOTICE } from "../operations/sms.ts";
import { MCP_TOOLS, type ToolHandlers, type ToolInputOf, operationRecord, providerOperation, runTool, toolDefinition } from "../operations/registry.ts";
import { CpeApiError } from "../session-errors.ts";
import { isRefusal } from "../scheduler.ts";
import { AgentSmsGuard, type AgentSmsReservation, AgentSmsRefusal, type AgentSmsSendPolicy } from "./agent-guard.ts";
import { resolveRecipientPhone } from "./phone.ts";
import { type SmsService, runAsAgent } from "./service.ts";
import type { SmsMessageRecord, SmsThreadSummary } from "./types.ts";

export type McpSmsAccess = "none" | "read" | "full";
export type McpSmsSendPolicy = AgentSmsSendPolicy;

const UNTRUSTED_NOTICE = SMS_UNTRUSTED_NOTICE;

const READ_TOOLS: ReadonlyArray<McpToolDefinition> = MCP_TOOLS.sms.filter((op) => operationRecord(op).access === "read").map(toolDefinition);
const WRITE_TOOLS: ReadonlyArray<McpToolDefinition> = MCP_TOOLS.sms.filter((op) => operationRecord(op).access === "write").map(toolDefinition);


/**
 * A send that failed this way never handed a message to the router: refused before any session
 * (validation, human admin, peer daemon, full queue, shutdown, latched breaker, the write gate, no
 * router connection, a connection that changed while the send waited) or answered with a CPE error
 * code. Transport failures stay charged, since send-sms may have reached the router.
 */
export function neverSent(err: unknown): boolean {
  // The scheduler's own refusals (the write gate, a missing or changed connection among them) come before any session
  return err instanceof CpeControlValidationError || isRefusal(err) || err instanceof CpeApiError;
}

function compactThread(t: SmsThreadSummary) {
  const m = t.latestMessage;
  return {
    threadKey: t.threadKey,
    displayName: t.displayName,
    phone: t.phone,
    replyPhone: t.replyPhone,
    unreadCount: t.unreadCount,
    totalCount: t.totalCount,
    latestOtp: t.latestOtp,
    latestMessage: { uid: m.uid, date: m.date, direction: m.direction, isUnread: m.isUnread, preview: m.content.slice(0, 200) },
  };
}

function compactMessage(m: SmsMessageRecord) {
  return {
    uid: m.uid,
    date: m.date,
    direction: m.direction,
    isUnread: m.isUnread,
    content: m.content,
    verificationCode: m.verificationCode,
    // An agent sees a code for ten minutes after FengSui first saw its message, then this mark
    ...(m.codeHidden ? { codeHidden: true } : {}),
    ...(m.pending ? { pending: true } : {}),
  };
}

/**
 * MCP tools for SMS with prompt-injection-aware guardrails: access tiers, explicit confirmation,
 * known-recipient send policy, hourly send budget, single-recipient sends and unread protection.
 */
export class SmsMcpTools implements McpToolProvider {
  readonly sms: SmsService;
  readonly #access: () => McpSmsAccess;
  /** The recipient policy and hourly budget; shared with token REST sends when the daemon passes `sms.agentGuard`. */
  readonly guard: AgentSmsGuard;

  /** Each limit is a value or a function read per call (the console's settings, else `.env`). */
  constructor(opts: {
    sms: SmsService;
    access: McpSmsAccess | (() => McpSmsAccess);
    sendPolicy?: McpSmsSendPolicy | (() => McpSmsSendPolicy);
    sendLimitPerHour?: number | (() => number);
    /** The guard to share (the daemon passes `sms.agentGuard`); otherwise one is built from the two limits above. */
    guard?: AgentSmsGuard;
    now?: () => number;
  }) {
    this.sms = opts.sms;
    const { access, sms } = opts;
    this.#access = typeof access === "function" ? access : () => access;
    this.guard =
      opts.guard ??
      new AgentSmsGuard({
        knowsRecipient: (phone) => sms.knowsRecipient(phone, { ownerSavedOnly: true }),
        sendPolicy: opts.sendPolicy ?? "known",
        sendLimitPerHour: opts.sendLimitPerHour ?? 10,
        ...(opts.now ? { now: opts.now } : {}),
      });
  }

  get access(): McpSmsAccess {
    return this.#access();
  }

  get sendPolicy(): McpSmsSendPolicy {
    return this.guard.sendPolicy;
  }

  get sendLimitPerHour(): number {
    return this.guard.sendLimitPerHour;
  }

  getToolDefinitions(): ReadonlyArray<McpToolDefinition> {
    if (this.access === "none") return [];
    return this.access === "full" ? [...READ_TOOLS, ...WRITE_TOOLS] : READ_TOOLS;
  }

  handles(toolName: string): boolean {
    return providerOperation("sms", toolName) !== null;
  }

  resourcePermission(uri: string): TokenPermission | null {
    return uri === "fengsui://sms/status" ? "sms-read" : null;
  }

  /** A router without SMS (a model nobody verified) offers no SMS tool: the server goes by the tools' read section, the resources and instructions by this. */
  #routerHasSms(): boolean {
    return !this.sms.scheduler.device.skips("sms");
  }

  instructions(): string {
    return this.access === "none" || !this.#routerHasSms()
      ? ""
      : `SMS tools read FengSui's encrypted mirror; ${UNTRUSTED_NOTICE} Only pass confirm: true to send_sms, mark_sms_read, delete_sms or upsert_contact when the user explicitly asked for that exact action.`;
  }

  listResources(): ReadonlyArray<McpResourceDescriptor> {
    return this.access === "none" || !this.#routerHasSms() ? [] : [{ uri: "fengsui://sms/status", name: "SMS Storage & Sync Status", mimeType: "application/json" }];
  }

  readResource(uri: string): unknown {
    return uri === "fengsui://sms/status" && this.access !== "none" && this.#routerHasSms() ? this.sms.getStatus() : undefined;
  }

  async execute(toolName: string, args: Record<string, unknown>, call = new McpCall()): Promise<Record<string, unknown>> {
    const op = providerOperation("sms", toolName);
    if (op === null) throw new McpToolError("UNKNOWN_TOOL", `Unknown SMS tool "${toolName}"`);
    if (this.access === "none" || (operationRecord(op).access === "write" && this.access !== "full")) {
      throw new McpToolError(
        "SMS_ACCESS_DENIED",
        `SMS tool "${toolName}" is not available with MCP_SMS_ACCESS=${this.access}`
      );
    }
    // Whoever reached this provider is an agent, so old one-time codes stay hidden whatever the transport
    return await runAsAgent(() => runTool(this.#handlers, op, args, call));
  }

  readonly #handlers: ToolHandlers<"sms"> = {
    smsThreads: ({ filter, search, limit }) => {
      const threads = this.sms.listThreads({ filter, search, limit });
      return { ok: true, untrustedDataNotice: UNTRUSTED_NOTICE, threads: threads.map(compactThread), status: this.sms.getStatus() };
    },
    smsThread: ({ threadKey, limit }) => {
      const thread = this.sms.getThread(threadKey);
      return {
        ok: true,
        untrustedDataNotice: UNTRUSTED_NOTICE,
        thread: {
          threadKey: thread.threadKey,
          phone: thread.phone,
          replyPhone: thread.replyPhone,
          contact: thread.contact,
          sender: { type: thread.sender.type, e164: thread.sender.e164, countryEn: thread.sender.countryEn, brandHint: thread.sender.brandHint },
          totalCount: thread.messages.length,
          messages: thread.messages.slice(-limit).map(compactMessage),
        },
      };
    },
    smsStatus: () => ({ ok: true, status: this.sms.getStatus() }),
    contacts: ({ query, limit }) => ({ ok: true, untrustedDataNotice: UNTRUSTED_NOTICE, contacts: this.sms.listContacts(query, limit) }),
    smsPreview: ({ phone, content, countryCode }) => {
      const preview = this.sms.previewSend({ phone, content, countryCode });
      const known = preview.recipient?.ok === true && this.sms.knowsRecipient(preview.recipient.phone, { ownerSavedOnly: true });
      return { ok: true, preview, recipientKnown: known, wouldBeAllowed: this.sendPolicy === "any" || known };
    },
    smsSync: async (mode) => ({ ok: true, summary: await this.sms.sync(mode, { priority: "normal" }) }),
    smsSend: async (input, args) => await this.#send(input, args),
    smsMarkRead: async ({ uids, threadKey }) => ({ ok: true, ...(await this.sms.markRead({ uids, threadKey })) }),
    smsDelete: async (input, args) => await this.#delete(input, args),
    contactUpsert: (contact) => ({ ok: true, contact: this.sms.upsertContact(contact, { source: "mcp" }) }),
  };

  async #send(input: ToolInputOf<"smsSend">, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (args["confirm"] !== true) {
      throw new McpToolError("CONFIRMATION_REQUIRED", "send_sms requires explicit { confirm: true }");
    }
    const resolved = resolveRecipientPhone(input.phone, input.countryCode ?? this.sms.defaultCountryCode);
    if (!resolved.ok) throw new CpeControlValidationError(resolved.error);
    const { content } = input;
    const preview = this.sms.previewSend({ content });
    if (!preview.withinLimit) {
      throw new CpeControlValidationError(
        `Message needs ${preview.encoding.segments} segments; the limit is ${preview.maxSegments}`
      );
    }
    // Contacts filed by an agent or a token do not count: otherwise upsert_contact would whitelist any number.
    // The budget slot is taken before awaiting; it is refunded only when no message was sent.
    let reservation: AgentSmsReservation;
    try {
      reservation = this.guard.admit([resolved.phone]);
    } catch (err) {
      if (err instanceof AgentSmsRefusal) throw new McpToolError(err.code, err.message);
      throw err;
    }
    let outcome: Awaited<ReturnType<SmsService["send"]>>;
    try {
      outcome = await this.sms.send({ phones: [resolved.phone], content, source: "mcp" });
    } catch (err) {
      if (neverSent(err)) reservation.refund();
      throw err;
    }
    if (!outcome.result.ok) {
      throw new McpToolError(
        "SMS_SEND_FAILED",
        `The router reported the SMS as failed${outcome.result.failCode ? ` (code ${outcome.result.failCode})` : ""}`,
        { result: outcome.result, resolvedPhones: outcome.resolvedPhones }
      );
    }
    return {
      ok: true,
      result: outcome.result,
      resolvedPhones: outcome.resolvedPhones,
      messages: outcome.messages.map(compactMessage),
    };
  }

  async #delete({ uids, includeUnread }: ToolInputOf<"smsDelete">, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (args["confirm"] !== true) {
      throw new McpToolError("CONFIRMATION_REQUIRED", "delete_sms requires explicit { confirm: true }");
    }
    if (!includeUnread) {
      const unread = this.sms.mirror.findByUids(uids).filter((m) => m.isUnread);
      if (unread.length > 0) {
        throw new McpToolError(
          "UNREAD_PROTECTED",
          `${unread.length} target message(s) are unread; pass includeUnread: true only if the user explicitly asked to delete unread messages`
        );
      }
    }
    return { ok: true, ...(await this.sms.deleteMessages({ uids })) };
  }
}
