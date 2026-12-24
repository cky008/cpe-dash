import type { TokenPermission } from "./console-policy.ts";
import type { McpInputSchema } from "./mcp-schema.ts";

/**
 * The contract between the MCP protocol engine (`FengSuiMcpServer`) and the domain tool modules
 * plugged into it. Providers never see JSON-RPC: they offer tools and resources, execute calls and
 * throw `McpToolError` for tool-level failures; the server enforces the token permission, the write
 * gate, the confirmation and the input schemas (from the operation
 * registry), and maps errors to tool results.
 */

export interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  };
  inputSchema: McpInputSchema;
}

/** Tool-level failure surfaced to agents as `{ ok: false, errorCode, message, ...details }` (`isError: true`). */
export class McpToolError extends Error {
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "McpToolError";
    this.code = code;
    this.details = details;
  }
}

/**
 * What a result says when identifiers in it are masked, so an agent neither takes a mask for a value nor
 * gives up: the owner decides it for each token.
 */
export const MASKED_RESULT_NOTICE = {
  identifiersMasked: true,
  maskingNotice: "Device identifiers in this result are masked for this token. If the task needs the real values, the owner can turn masking off for this token under FengSui settings → Tokens & AI.",
} as const;

/** One MCP call: whether its token gets masked copies, and whether anything in the answer was one. */
export class McpCall {
  readonly redact: boolean;
  #masked = false;

  /** Masked unless the caller's token says otherwise. */
  constructor(redact = true) {
    this.redact = redact;
  }

  /** `value` as this caller may see it, through one of the `…ForOutput` functions of src/redact.ts. */
  output<T>(value: T, forOutput: (value: T, redact: boolean) => T): T {
    const shown = forOutput(value, this.redact);
    if (shown !== value) this.#masked = true;
    return shown;
  }

  /** Whether `output` handed out a masked copy. */
  get masked(): boolean {
    return this.#masked;
  }
}

export interface McpResourceDescriptor {
  uri: string;
  name: string;
  mimeType: "application/json";
}

/**
 * Domain tool module plugged into the MCP server (`CoreMcpTools`, `SmsMcpTools`…). What a tool is (its
 * definition, whether it changes anything, the token permission, the router writes the gate checks,
 * the read section it needs) is its operation's record in the operation registry, which the server
 * reads; a provider says which of its tools it offers now and runs them.
 */
export interface McpToolProvider {
  /** The tools it offers now: its operations' definitions (agent testing only while its switch is on). */
  getToolDefinitions(): ReadonlyArray<McpToolDefinition>;
  handles(toolName: string): boolean;
  /** Whether this router has what the tool needs beyond its read section (e.g. a setting FengSui implements here); default `true`. */
  isAvailable?(toolName: string): boolean;
  /** `call`: whose call it is; everything with identifiers goes out through `call.output`. */
  execute(toolName: string, args: Record<string, unknown>, call?: McpCall): Promise<Record<string, unknown>>;
  listResources?(): ReadonlyArray<McpResourceDescriptor>;
  readResource?(uri: string, call?: McpCall): unknown;
  /** The token permission a resource needs (`null`: none); default none. */
  resourcePermission?(uri: string): TokenPermission | null;
  /** What an agent is told on connecting, for a token with these permissions. */
  instructions?(permissions: ReadonlySet<TokenPermission>): string;
}
