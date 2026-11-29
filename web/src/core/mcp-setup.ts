/**
 * Copy-ready MCP client setup for the console's "connect an agent" guide. Pure strings: the token
 * the owner pastes stays in the page (never stored or sent), and the shell command quotes every
 * value so a token with `$`, quotes or spaces cannot turn into shell syntax.
 */

import { interpolate } from "./i18n.ts";

/** Shown until a token is pasted or created: a read-only token is the one to give an agent. */
export const TOKEN_PLACEHOLDER = "<READ_ONLY_TOKEN>";
/**
 * Claude Desktop cannot take a URL: it installs FengSui's extension (an MCP Bundle, built by scripts/build-mcpb.ts),
 * which each release carries as fengsui-<version>.mcpb.
 */
export const DESKTOP_EXTENSION_URL = "https://github.com/cky008/cpe-dash/releases/latest";
/** The static demo has no daemon behind it; its guide shows the documentation domain instead. */
export const DEMO_ORIGIN = "https://cpe.example.com";

export function mcpEndpoint(origin: string, demo: boolean): string {
  return `${(demo ? DEMO_ORIGIN : origin).replace(/\/+$/, "")}/mcp`;
}

export function tokenOrPlaceholder(raw: string): string {
  return raw.trim() || TOKEN_PLACEHOLDER;
}

/** For display only (screenshots, screen sharing): the copied text keeps the real token. */
export function maskToken(token: string): string {
  if (token === TOKEN_PLACEHOLDER) return token;
  return `${"•".repeat(8)}${token.length > 8 ? token.slice(-4) : ""}`;
}

/**
 * The prompt for an agent is pasted into an AI chat, which keeps it with the model's provider: it carries
 * the placeholder, never the token. The token goes only into the command and the JSON, which stay on the
 * owner's machine.
 */
export function agentPrompt(template: string, url: string): string {
  return interpolate(template, { url, token: TOKEN_PLACEHOLDER });
}

/** POSIX single-quoted word: `'` becomes `'\''`. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function claudeCodeCommand(url: string, token: string): string {
  return `claude mcp add --transport http fengsui ${shellQuote(url)} --header ${shellQuote(`Authorization: Bearer ${token}`)}`;
}

/** `mcpServers` entry for remote (Streamable HTTP) clients: `.mcp.json`, Cursor, VS Code, … */
export function mcpJsonConfig(url: string, token: string): string {
  return JSON.stringify({ mcpServers: { fengsui: { type: "http", url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
}
