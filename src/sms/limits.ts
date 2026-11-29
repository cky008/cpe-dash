/**
 * How much one SMS request may name, in one place for every layer that checks it: the input readers
 * (REST, MCP, the demo), the service and the Telegram bot. The agents' limits are smaller on purpose:
 * an agent works through a conversation in its context and should delete little at a time.
 */
export const SMS_LIMITS = {
  /** Messages one request may mark read, restore or delete for good. */
  uidsPerRequest: 200,
  /** Messages one request may delete from the router. */
  deletePerRequest: 50,
  /** Messages an agent may delete in one call. */
  mcpDeletePerCall: 20,
  /** Messages an agent may mark read in one call. */
  mcpReadPerCall: 50,
  /** Conversations a REST list returns: the default and the most. */
  restThreads: 500,
  /** Conversations an agent's list returns: the default and the most. */
  mcpThreads: { fallback: 20, max: 50 },
  /** Messages of one conversation an agent reads: the default and the most. */
  mcpThreadMessages: { fallback: 30, max: 100 },
  /** Contacts a REST search returns: the default and the most. */
  restContacts: { fallback: 500, max: 5000 },
  /** Contacts an agent's search returns: the default and the most. */
  mcpContacts: { fallback: 20, max: 50 },
  /** The largest `.vcf` FengSui imports, by REST or from a Telegram chat. */
  vcfBytes: 4 * 1024 * 1024,
} as const;
