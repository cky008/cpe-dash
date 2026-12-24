import { TOKEN_PERMISSIONS, type TokenPermission, permissionsForScope } from "./console-policy.ts";
import type { FengSuiCore } from "./core.ts";
import { gateRefuses } from "./device-access.ts";
import { CONTROL_FEATURES, isCellularWriteFeature, SECURITY_SWITCHES, type SecuritySwitch, WRITE_FEATURES, type WriteFeature } from "./features.ts";
import { parseJsonSafeNullProto } from "./json-safe.ts";
import { type AgentExperimentalOptions, CoreMcpTools } from "./mcp-core-tools.ts";
import { MCP_META_PROTOCOL_VERSION, MCP_META_SERVER_INFO, decodeMcpHeaderValue, mcpNameOf } from "./mcp-headers.ts";
import { validateToolArguments } from "./mcp-schema.ts";
import { MASKED_RESULT_NOTICE, McpCall, McpToolError, type McpToolDefinition, type McpToolProvider } from "./mcp-tool-provider.ts";
import type { OperationRecord } from "./operations/record.ts";
import { mcpBinding, operationActions, operationRecord, toolDefinition, toolOperation } from "./operations/registry.ts";
import { type AvoidanceBroadcastPayload, DeviceNotIdentifiedError, DeviceReadOnlyError, type MutexSessionScheduler } from "./scheduler.ts";
import { refusalOf } from "./refusal.ts";
import type { SelfHealStatus } from "./self-heal-status.ts";
import { inertRouterText, isProtocolVerified } from "./firmware.ts";
import { FENGSUI_VERSION } from "./version.ts";

/**
 * Protocol revisions this server implements, newest first. `2026-07-28` is stateless: each request
 * carries its version in `_meta`, `server/discover` replaces the `initialize` handshake, and results
 * carry `resultType`. The older revisions keep the `initialize` flow (dual-era server).
 */
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export const LATEST_MCP_PROTOCOL_VERSION = SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
/** Stateless revisions (no `initialize`; version, client info and capabilities in every request's `_meta`). */
export const MODERN_MCP_PROTOCOL_VERSIONS: ReadonlyArray<string> = ["2026-07-28"];
/** `initialize` is the legacy handshake, so it negotiates at most this revision. */
export const LATEST_LEGACY_MCP_PROTOCOL_VERSION = "2025-11-25";
/** JSON-RPC errors defined by 2026-07-28. */
export const MCP_HEADER_MISMATCH = -32020;
export const MCP_UNSUPPORTED_PROTOCOL_VERSION = -32022;
/** Resource not found: `-32002` up to 2025-11-25, `-32602` (Invalid params) since 2026-07-28. */
export const MCP_LEGACY_RESOURCE_NOT_FOUND = -32002;

/** The security switches in a sentence: "the DMZ and the firewall". */
function switchList(names: ReadonlyArray<SecuritySwitch>, word: "and" | "or"): string {
  return names.map((name) => (name === "upnp" ? "UPnP" : name === "dmz" ? "the DMZ" : "the firewall")).join(` ${word} `);
}

/** Removed by 2026-07-28 (stateless core): a modern request for one is an unknown method. */
const REMOVED_IN_MODERN: ReadonlySet<string> = new Set(["initialize", "ping", "logging/setLevel"]);

/**
 * `ttlMs` for the 2026-07-28 `CacheableResult`s. Lists change only when the router does (another
 * model, a section it turns out to lack), and every call is checked again on the server; resource
 * contents are live router data. `cacheScope` is always `private`: results belong to one API token.
 */
const MODERN_CACHE_TTL_MS: Readonly<Record<string, number>> = {
  "server/discover": 300_000,
  "tools/list": 300_000,
  "resources/list": 300_000,
  "resources/read": 0,
};

/** Routing headers of a Streamable HTTP POST (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`). */
export interface McpHttpRequestHeaders {
  protocolVersion?: string;
  method?: string;
  name?: string;
}

/** A JSON-RPC answer plus the HTTP status the Streamable HTTP transport must use for it. */
export interface McpHttpOutcome {
  status: number;
  body: JsonRpcResponse | null;
}

const SERVER_INFO = {
  name: "fengsui-cpe-dash",
  title: "FengSui (烽燧) MCP server for 4G/5G routers",
  version: FENGSUI_VERSION,
} as const;

function isSupportedVersion(version: string): boolean {
  return (SUPPORTED_MCP_PROTOCOL_VERSIONS as ReadonlyArray<string>).includes(version);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

/** What the caller's token may do (a trusted caller: everything). */
type Grant = ReadonlySet<TokenPermission>;
const FULL_GRANT: Grant = new Set(TOKEN_PERMISSIONS);

/** Who a message comes from: what its token may do, and whether identifiers are masked in what it gets. */
interface Caller {
  readonly grant: Grant;
  readonly redact: boolean;
}

/** `true` stands for a read token (it reads SMS), `false` for a trusted caller; a list is the token's permissions. */
function grantOf(access: boolean | ReadonlyArray<TokenPermission>): Grant {
  if (Array.isArray(access)) return new Set(access);
  return access === true ? new Set(permissionsForScope("read")) : FULL_GRANT;
}

/** A tool's operation in the registry (`null`: no such tool). */
function recordOf(toolName: string): OperationRecord | null {
  const op = toolOperation(toolName);
  return op === null ? null : operationRecord(op);
}

/** The permission a tool needs: its operation's. */
function permissionFor(toolName: string): TokenPermission | null {
  return recordOf(toolName)?.permission ?? null;
}

/** Whether a tool changes anything (the mutation switch and read-only tokens go by it). */
function isMutating(toolName: string): boolean {
  return recordOf(toolName)?.access === "write";
}

function mayUse(grant: Grant, toolName: string): boolean {
  const needed = permissionFor(toolName);
  return needed === null || grant.has(needed);
}

function mayRead(grant: Grant, provider: McpToolProvider, uri: string): boolean {
  const needed = provider.resourcePermission?.(uri) ?? null;
  return needed === null || grant.has(needed);
}

export interface FengSuiMcpServerOptions {
  /** Served by the built-in `CoreMcpTools` provider, which always comes first. */
  core: FengSuiCore;
  /**
   * List and run the write tools (the console's master switch, else `MCP_ALLOW_MUTATIONS`; read per call so a
   * change applies at once); left out, they stay hidden and refused, as by default.
   */
  allowMutations?: boolean | (() => boolean);
  /** Further domain providers (e.g. `SmsMcpTools`). */
  toolProviders?: ReadonlyArray<McpToolProvider>;
  /** What WAN self-healing will do next, for `get_cpe_session_status` (default: off). */
  selfHealStatus?: () => SelfHealStatus;
  /** Agents testing experimental writes on a model nobody verified (`set_experimental_write`); absent: never offered. */
  experimental?: AgentExperimentalOptions;
  /** Every `tools/call` of a known tool, refused or not (the AI agent test's reminder waits for its last call). */
  onToolCall?: (toolName: string) => void;
}

/**
 * Zero-dependency Model Context Protocol (MCP) JSON-RPC 2.0 server, mounted by the serve daemon on
 * Streamable HTTP (`POST /mcp`). Stdio-only agents reach it through `cpe-dash mcp`
 * (`McpStdioBridge`), so every tool call shares the daemon's single CPE session scheduler.
 *
 * This class is the protocol engine (versions, routing headers, confirmation and schema gates, the
 * mutation switch, error mapping); the tools and resources come from `McpToolProvider`s.
 */
/**
 * The router's model as an agent reads it in a tool description or the instructions: what the router
 * reports, as inert text in quotes and said to be the router's, so a tampered answer cannot read as
 * an instruction (audit 3.7).
 */
export function routerModelForAgents(model: string | null | undefined): string {
  return `model "${inertRouterText(model ?? "")}" as the router reports it`;
}

export class FengSuiMcpServer {
  readonly #allowMutations: () => boolean;
  /** `CoreMcpTools` followed by the configured domain providers, in listing order. */
  readonly toolProviders: ReadonlyArray<McpToolProvider>;
  /** Attached to `BROWSER_SESSION_YIELDED` tool errors. */
  readonly #avoidanceState: () => AvoidanceBroadcastPayload;
  /** The write gate's view of the router (on a model nobody verified, the router writes it refuses are hidden and refused). */
  readonly #scheduler: MutexSessionScheduler;
  readonly #onToolCall: ((toolName: string) => void) | null;

  get allowMutations(): boolean {
    return this.#allowMutations();
  }

  constructor(options: FengSuiMcpServerOptions) {
    const allow = options.allowMutations;
    this.#allowMutations = typeof allow === "function" ? allow : () => allow === true;
    this.toolProviders = [
      new CoreMcpTools(options.core, { selfHealStatus: options.selfHealStatus, experimental: options.experimental }),
      ...(options.toolProviders ?? []),
    ];
    const { scheduler } = options.core;
    this.#scheduler = scheduler;
    this.#onToolCall = options.onToolCall ?? null;
    this.#avoidanceState = () => scheduler.getAvoidanceState();
  }

  /**
   * Tools this caller may see: mutating tools are hidden by `MCP_ALLOW_MUTATIONS=false` and for
   * read-only tokens; on a router of an unverified model, router writes the gate refuses there (the
   * others show in their experimental form); and tools for what this router turned out not to provide.
   */
  getToolDefinitions(access: boolean | ReadonlyArray<TokenPermission> = false): ReadonlyArray<McpToolDefinition> {
    const grant = grantOf(access);
    return this.toolProviders.flatMap((p) =>
      p
        .getToolDefinitions()
        .filter((tool) => mayUse(grant, tool.name) && (this.allowMutations || !isMutating(tool.name)) && this.#hasWhatItNeeds(tool.name) && (p.isAvailable?.(tool.name) ?? true))
        .flatMap((tool) => {
          const shown = this.#onThisRouter(tool);
          return shown.definition ? [shown.definition] : [];
        })
    );
  }

  /**
   * How a tool shows on this router, by the write gate's answer for each of its actions. Not a router
   * write, or one verified on a verified model, or no model yet: as it is (the scheduler still checks
   * the model before the write). A write shows only while the gate has each of its features and actions
   * open; an experimental one, on any model, is marked so and asks for `confirm: true`, and a model
   * nobody verified takes its generic form (marked verified by users where they checked it). `refused`
   * names the first feature that is not open, and `disabled` whether its owner turned it off.
   */
  #onThisRouter(tool: McpToolDefinition): { definition: McpToolDefinition | null; refused: WriteFeature | null; disabled: boolean; waiting?: boolean } {
    const device = this.#scheduler.device;
    const op = toolOperation(tool.name);
    const actions = op === null ? [] : operationActions(op);
    if (actions.length === 0) return { definition: tool, refused: null, disabled: false };
    const needs = actions.map((action) => ({ feature: CONTROL_FEATURES[action] as WriteFeature, access: device.actionAccess(action) }));
    // A write that goes by what the router showed is not offered before the router is identified. With no
    // model known at all, the original writes and the cellular settings still show: their session confirms the model
    const waits = ({ access, feature }: (typeof needs)[number]): boolean =>
      access === "unknown" && (device.current !== null || !(isProtocolVerified(feature) || isCellularWriteFeature(feature)));
    const some = needs.some((need) => need.feature === "securitySwitches") ? device.verifiedSwitches : null;
    // Part of the security switches is verified: the tool stays while its owner leaves the write on, and says which part is what
    if (some && needs.every((need) => need.access !== "disabled")) {
      const open = needs.every((need) => need.access === "experimental");
      const others = SECURITY_SWITCHES.filter((name) => !some.includes(name));
      const either = switchList(others, "or");
      const known = switchList(some, "and");
      const are = (names: ReadonlyArray<SecuritySwitch>): string => (names.length > 1 ? "are" : "is");
      const model = routerModelForAgents(device.snapshot().model);
      const description = `${known.charAt(0).toUpperCase()}${known.slice(1)} ${are(some)} VERIFIED BY USERS on this router; ${switchList(others, "and")} ${are(others)} ${open
        ? `EXPERIMENTAL on it (${model}, verification is per feature; FengSui sends this write once, in the form its interface notes give, and reads every result back). A call with ${either} in it is an experimental write as a whole.`
        : `not open on it (${model}, FengSui has not found what they need), and a call with ${either} in it is refused.`} ${tool.description} Pass confirm: true only when the user explicitly asked for this exact change.`;
      return { definition: { ...tool, description }, refused: null, disabled: false };
    }
    const closed = needs.find((need) => gateRefuses(need.access) || waits(need)) ?? null;
    if (closed) return { definition: null, refused: closed.feature, disabled: closed.access === "disabled", waiting: closed.access === "unknown" };
    const experimental = needs.some((need) => need.access === "experimental");
    if (!experimental && !device.unverifiedModel) return { definition: tool, refused: null, disabled: false };
    const model = routerModelForAgents(device.snapshot().model);
    const scope = !device.unverifiedModel ? "this feature was not verified on it" : device.hasFeatureReports ? "verification is per feature" : "a model FengSui was not verified on";
    // A brand with a driver of its own writes that driver's forms, not the generic ones of an unverified model
    const generic = (op === null || !device.unverifiedModel ? undefined : mcpBinding(op).onUnverified?.(tool, { lteBands: device.experimentalLteBands, lockRats: device.experimentalLockRats, ownDriver: !this.#scheduler.driver.hasVerifiedModel })) ?? tool;
    return {
      refused: null,
      disabled: false,
      definition: {
        ...generic,
        description: `${experimental ? "EXPERIMENTAL" : "VERIFIED BY USERS"} on this router (${model}, ${scope}${experimental ? "; FengSui sends this write once, in the form its interface notes give, and reads every result back" : ""}): ${generic.description} Pass confirm: true only when the user explicitly asked for this exact change.`,
      },
    };
  }

  /** The part of the router a tool's operation needs: where the router turned out not to have it, the tool is not listed. */
  #hasWhatItNeeds(toolName: string): boolean {
    const section = recordOf(toolName)?.section;
    return section === undefined || !this.#scheduler.device.skips(section);
  }

  isSupportedProtocolVersion(version: string | undefined): boolean {
    if (!version) return true;
    return (SUPPORTED_MCP_PROTOCOL_VERSIONS as ReadonlyArray<string>).includes(version.trim());
  }

  /**
   * Process a raw JSON-RPC 2.0 string message (stdio semantics: errors are JSON-RPC errors).
   * Returns `null` when the message is a valid JSON-RPC notification (`id === undefined`).
   * Identifiers are masked unless `redact` is `false`.
   */
  async handleRawJsonMessage(rawText: string, redact = true): Promise<JsonRpcResponse | null> {
    return (await this.#handle(rawText, null, { grant: FULL_GRANT, redact })).body;
  }

  /**
   * Process a Streamable HTTP POST body. Adds the 2026-07-28 transport rules: the routing headers
   * must mirror the body (`400` + `-32020` otherwise), unsupported versions answer `400` + `-32022`,
   * and a modern request for an unknown method answers `404`. Legacy requests keep `200` throughout.
   */
  /**
   * `permissions`: what the caller's token may do (it sees and calls only that); `readOnly: true` stands
   * for a read token's (SMS reading), `readOnly: false` for a trusted caller (everything). The caller
   * always says which: no default hands out every permission (audit 3.9). `redact`: whether its token
   * gets identifiers masked; left out, it does.
   */
  async handleHttpMessage(
    rawText: string,
    headers: McpHttpRequestHeaders,
    opts: ({ readonly permissions: ReadonlyArray<TokenPermission> } | { readonly readOnly: boolean }) & { readonly redact?: boolean }
  ): Promise<McpHttpOutcome> {
    return await this.#handle(rawText, headers, { grant: grantOf("permissions" in opts ? opts.permissions : opts.readOnly), redact: opts.redact !== false });
  }

  async #handle(rawText: string, http: McpHttpRequestHeaders | null, caller: Caller): Promise<McpHttpOutcome> {
    const reply = (status: number, id: JsonRpcId, code: number, message: string, data?: unknown): McpHttpOutcome => ({
      status,
      body: { jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } },
    });
    let parsed: unknown;
    try {
      parsed = parseJsonSafeNullProto(rawText);
    } catch {
      return reply(200, null, -32700, "Parse error: invalid JSON");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return reply(200, null, -32600, "Invalid Request: expected single JSON-RPC 2.0 object (batches disabled)");
    }
    const req = parsed as Partial<JsonRpcRequest>;
    const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== undefined;
    if (hasId && typeof req.id !== "string" && typeof req.id !== "number") {
      return reply(200, null, -32600, "Invalid JSON-RPC id: must be string or number");
    }
    const rpcId: JsonRpcId = hasId ? (req.id as string | number) : null;
    if (req.jsonrpc !== "2.0" || typeof req.method !== "string" || !req.method) {
      return reply(200, rpcId, -32600, "Invalid JSON-RPC 2.0 envelope");
    }
    const method = req.method;
    const params = asRecord(req.params) ?? (Object.create(null) as Record<string, unknown>);

    // Notifications (e.g. `notifications/initialized`, `notifications/cancelled`) produce no response
    if (!hasId) {
      return { status: 202, body: null };
    }

    const metaVersion = asRecord(params["_meta"])?.[MCP_META_PROTOCOL_VERSION];
    const requested = typeof metaVersion === "string" ? metaVersion : undefined;
    const unsupported = (version: string): McpHttpOutcome =>
      reply(http ? 400 : 200, rpcId, MCP_UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
        supported: [...SUPPORTED_MCP_PROTOCOL_VERSIONS],
        requested: version,
      });
    const headerVersion = http?.protocolVersion?.trim() || undefined;
    if (headerVersion !== undefined && !isSupportedVersion(headerVersion)) return unsupported(headerVersion);
    if (requested !== undefined && !isSupportedVersion(requested)) return unsupported(requested);
    const modern = requested !== undefined && MODERN_MCP_PROTOCOL_VERSIONS.includes(requested);

    if (http && (requested !== undefined || (headerVersion !== undefined && MODERN_MCP_PROTOCOL_VERSIONS.includes(headerVersion)))) {
      const mismatch = (message: string): McpHttpOutcome => reply(400, rpcId, MCP_HEADER_MISMATCH, `Header mismatch: ${message}`);
      if (headerVersion === undefined) return mismatch("missing MCP-Protocol-Version header");
      if (requested === undefined) return mismatch(`MCP-Protocol-Version ${headerVersion} but the body _meta carries no protocol version`);
      if (headerVersion !== requested) return mismatch(`MCP-Protocol-Version header ${headerVersion} does not match body ${requested}`);
      if (modern) {
        if (!http.method) return mismatch("missing Mcp-Method header");
        if (http.method !== method) return mismatch(`Mcp-Method header value '${http.method}' does not match body value '${method}'`);
        const bodyName = mcpNameOf(method, params);
        if (bodyName !== null) {
          const headerName = http.name === undefined ? undefined : decodeMcpHeaderValue(http.name);
          if (headerName === undefined) return mismatch("missing Mcp-Name header");
          if (headerName !== bodyName) return mismatch(`Mcp-Name header value '${headerName ?? "?"}' does not match body value '${bodyName}'`);
        }
      }
    }

    try {
      if (modern && REMOVED_IN_MODERN.has(method)) {
        throw new McpProtocolRpcError(-32601, `Method not found: ${method} (removed in ${requested})`);
      }
      const result = await this.#dispatchMethod(method, params, modern, caller);
      // Stateless results declare their completion, cacheability and the server in `_meta`
      const ttlMs = MODERN_CACHE_TTL_MS[method];
      const body = modern
        ? {
            ...(asRecord(result) ?? {}),
            ...(ttlMs !== undefined ? { ttlMs, cacheScope: "private" } : {}),
            resultType: "complete",
            _meta: { ...(asRecord(asRecord(result)?.["_meta"]) ?? {}), [MCP_META_SERVER_INFO]: { ...SERVER_INFO } },
          }
        : result;
      return { status: 200, body: { jsonrpc: "2.0", id: rpcId, result: body } };
    } catch (err) {
      if (err instanceof McpProtocolRpcError) {
        return reply(http && modern && err.code === -32601 ? 404 : 200, rpcId, err.code, err.message, err.data);
      }
      return reply(200, rpcId, -32603, err instanceof Error ? err.message : "Internal MCP error");
    }
  }

  #instructions(): string {
    const device = this.#scheduler.device;
    const model = routerModelForAgents(device.snapshot().model);
    // Not the ones still to be identified: their tools are not listed either
    const open = WRITE_FEATURES.filter((feature) => ["allowed", "experimental"].includes(device.writeAccess(feature)));
    let unverified: string[] = [];
    if (open.length === 0 && device.current !== null && WRITE_FEATURES.some((feature) => device.writeAccess(feature) === "unknown")) {
      unverified = [`FengSui has not finished identifying this router (${model}): list the tools again in a moment for the changes it can make.`];
    } else if (device.writes === "experimental" && device.hasFeatureReports) {
      const some = device.writeState("securitySwitches") === "disabled" ? null : device.verifiedSwitches;
      const part = (feature: WriteFeature, names: ReadonlyArray<SecuritySwitch>): string => (some && feature === "securitySwitches" ? `${feature} [${names.join(", ")}]` : feature);
      const verified = WRITE_FEATURES.filter(feature => device.writeState(feature) === "verified" || (some && feature === "securitySwitches")).map(feature => part(feature, some ?? []));
      const experimental = open.filter(feature => device.writeState(feature) === "enabled").map(feature => part(feature, SECURITY_SWITCHES.filter(name => !some?.includes(name))));
      unverified.push(device.reportVerified
        ? `Device reports for this router (${model}) confirm every feature FengSui does on it. Check the firmware in the report.`
        : `Device reports for this router (${model}) confirm individual features. Check the firmware in the report.`);
      if (verified.length) unverified.push(`Writes verified by users (${verified.join(", ")}).`);
      if (experimental.length) unverified.push(`Experimental writes (${experimental.join(", ")}) still need confirmation on this model.`);
      unverified.push(verified.length + experimental.length
        ? "Each request is sent once and read back. The owner can turn each off. Pass confirm: true only when the user explicitly asked for that exact change."
        : "No write is open on it. No tool can change it.");
    } else if (device.writes === "experimental") {
      unverified =
        open.length === 0
          ? [`This router (${model}) is a model FengSui was not verified on, and no write is open on it (FengSui implements none for it, or its owner turned them off): no tool can change it.`]
          : [
              `This router (${model}) is a model FengSui was not verified on. The writes FengSui implements for it are open as experimental writes (${open.join(", ")}): each request is sent once and read back, and its owner can turn each off. Their tools say so and need confirm: true; pass it only when the user explicitly asked for that exact change.`,
            ];
    } else if (device.hasExperimentalWrites) {
      const experimental = open.filter(feature => device.writeState(feature) === "enabled");
      if (experimental.length) {
        unverified = [`FengSui was verified on this router's model (${model}), these writes apart: ${experimental.join(", ")}. They are open as experimental writes: each request is sent once and read back, and its owner can turn each off. Pass confirm: true only when the user explicitly asked for that exact change.`];
      }
    }
    return [...this.toolProviders.flatMap((p) => (p.instructions ? [p.instructions()] : [])), ...unverified].filter(Boolean).join(" ");
  }

  async #dispatchMethod(method: string, params: Record<string, unknown>, modern: boolean, caller: Caller): Promise<unknown> {
    const { grant } = caller;
    switch (method) {
      case "initialize": {
        const requestedVer =
          typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : "";
        const negotiated =
          isSupportedVersion(requestedVer) && !MODERN_MCP_PROTOCOL_VERSIONS.includes(requestedVer)
            ? requestedVer
            : LATEST_LEGACY_MCP_PROTOCOL_VERSION;

        return {
          protocolVersion: negotiated,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: { ...SERVER_INFO },
          instructions: this.#instructions(),
        };
      }

      case "server/discover":
        // A DiscoverResult is a CacheableResult whatever version the probe declared
        return {
          resultType: "complete",
          ttlMs: MODERN_CACHE_TTL_MS["server/discover"],
          cacheScope: "private",
          supportedVersions: [...SUPPORTED_MCP_PROTOCOL_VERSIONS],
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          instructions: this.#instructions(),
          _meta: { [MCP_META_SERVER_INFO]: { ...SERVER_INFO } },
        };

      case "ping":
        return {};

      case "tools/list":
        return {
          tools: this.getToolDefinitions([...grant]),
        };

      case "tools/call": {
        const toolName = typeof params["name"] === "string" ? params["name"] : "";
        const rawArgs = params["arguments"];
        const args =
          rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : (Object.create(null) as Record<string, unknown>);
        return await this.#executeToolCall(toolName, args, caller);
      }

      case "resources/list":
        return { resources: this.toolProviders.flatMap((p) => (p.listResources?.() ?? []).filter((r) => mayRead(grant, p, r.uri))) };

      case "resources/read": {
        const uri = typeof params["uri"] === "string" ? params["uri"] : "";
        // A resource the token may not read is answered as one that does not exist
        const data = this.toolProviders.map((p) => (mayRead(grant, p, uri) ? p.readResource?.(uri, new McpCall(caller.redact)) : undefined)).find((value) => value !== undefined);
        if (data === undefined) {
          throw new McpProtocolRpcError(modern ? -32602 : MCP_LEGACY_RESOURCE_NOT_FOUND, `Resource not found: "${uri}"`, { uri });
        }
        return {
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: JSON.stringify(data, null, 2),
            },
          ],
        };
      }

      default:
        throw new McpProtocolRpcError(-32601, `Method not found: ${method}`);
    }
  }

  async #executeToolCall(
    toolName: string,
    args: Record<string, unknown>,
    { grant, redact }: Caller
  ): Promise<{
    content: Array<{ type: "text"; text: string }>;
    structuredContent: Record<string, unknown>;
    isError: boolean;
  }> {
    const wrapOk = (payload: Record<string, unknown>) => ({
      content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
      isError: false,
    });

    const wrapErr = (code: string, message: string, extra: Record<string, unknown> = {}) => {
      const payload = { ok: false, errorCode: code, message, ...extra };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
        isError: true,
      };
    };

    const provider = this.toolProviders.find((p) => p.handles(toolName));
    if (provider) this.#onToolCall?.(toolName);
    const needed = provider ? permissionFor(toolName) : null;
    if (provider && needed !== null && !grant.has(needed)) {
      // A token that may change nothing keeps the old answer; another one is told what it lacks
      const changesNothing = [...grant].every((permission) => permission === "sms-read");
      return isMutating(toolName) && changesNothing
        ? wrapErr("READ_ONLY_TOKEN", "This Bearer token is read-only; mutating tools need a token allowed to make the change (set in the console under FengSui settings → Tokens)")
        : wrapErr("TOKEN_NOT_PERMITTED", `This token may not use ${toolName}: it needs the "${needed}" permission (set in the console under FengSui settings → Tokens)`, { permission: needed });
    }
    if (provider && isMutating(toolName) && !this.allowMutations) {
      return wrapErr(
        "MUTATIONS_DISABLED",
        "Mutating MCP tools are disabled by server configuration (MCP_ALLOW_MUTATIONS=false)"
      );
    }
    // The write gate, before anything else touches the call (the scheduler refuses it as well); the
    // tool's contract is the one this router shows (an experimental write asks for confirm)
    const listed = provider?.getToolDefinitions().find((tool) => tool.name === toolName);
    const shown = provider && listed ? this.#onThisRouter(listed) : null;
    if (provider && listed && shown?.definition === null) {
      // Not identified yet, with or without a model: said as that, not as a router that cannot
      if (shown.waiting) {
        const waiting = new DeviceNotIdentifiedError();
        return wrapErr("DEVICE_NOT_IDENTIFIED", waiting.messageEn, { messageZh: waiting.messageZh });
      }
      const refused = new DeviceReadOnlyError(this.#scheduler.device.snapshot().model ?? "?", shown.refused, shown.disabled);
      return wrapErr(refused.errorCode, refused.messageEn, { messageZh: refused.messageZh, model: refused.model, feature: refused.feature });
    }
    // Enforce the advertised contract before any work: explicit confirmation first, then the schema
    // (also for a tool left out of the list because this router lacks what it reads: called by name, it still runs;
    // a tool its provider does not list at all is checked against the registry's own definition)
    const op = toolOperation(toolName);
    const definition = shown?.definition ?? listed ?? (provider && op !== null ? toolDefinition(op) : undefined);
    if (definition) {
      if (definition.inputSchema.properties["confirm"] !== undefined && args["confirm"] !== true) {
        return wrapErr("CONFIRMATION_REQUIRED", `${toolName} requires explicit { confirm: true }`);
      }
      const violation = validateToolArguments(definition.inputSchema, args);
      if (violation) {
        return wrapErr("VALIDATION_ERROR", `Invalid arguments for ${toolName}: ${violation}`);
      }
    }

    try {
      if (!provider) {
        throw new McpProtocolRpcError(-32602, `Unknown MCP tool "${toolName}"`);
      }
      const call = new McpCall(redact);
      const payload = await provider.execute(toolName, args, call);
      return wrapOk(call.masked ? { ...MASKED_RESULT_NOTICE, ...payload } : payload);
    } catch (err) {
      if (err instanceof McpProtocolRpcError) {
        throw err;
      }
      // The refusals every entrance shares (refusal.ts): `message` in English, `messageZh` beside it when there is one
      const refusal = refusalOf(err, { avoidance: () => this.#avoidanceState() });
      if (refusal) {
        return wrapErr(refusal.errorCode, refusal.messageEn, { ...(refusal.messageZh !== null ? { messageZh: refusal.messageZh } : {}), ...refusal.details });
      }
      if (err instanceof McpToolError) {
        return wrapErr(err.code, err.message, { ...err.details });
      }
      return wrapErr(
        "CPE_EXECUTION_ERROR",
        err instanceof Error ? err.message : String(err)
      );
    }
  }
}


class McpProtocolRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "McpProtocolRpcError";
    this.code = code;
    this.data = data;
  }
}
