import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

export const STATIC_CSP =
  "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

/** Build output named by its content hash (scripts/build-web.ts: `emit` and esbuild's `[hash]`): its bytes never change under its URL. */
const HASHED_ASSET = /^assets\/[a-z]+\.[0-9A-Za-z]{8,10}\.(?:js|css)$/;
/** The console is a few dozen files; keep each one's bytes and validator until it changes on disk. */
const MAX_CACHED_FILES = 256;
const MAX_CACHED_BYTES = 4 * 1024 * 1024;

interface CachedFile {
  size: number;
  mtimeMs: number;
  raw: Buffer;
  etag: string;
}

const FILE_CACHE = new Map<string, CachedFile>();

async function loadFile(realTarget: string, size: number, mtimeMs: number): Promise<CachedFile> {
  const cached = FILE_CACHE.get(realTarget);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached;
  const raw = await fsp.readFile(realTarget);
  const etag = `W/"${crypto.createHash("sha256").update(raw).digest("base64url").slice(0, 22)}"`;
  const file: CachedFile = { size, mtimeMs, raw, etag };
  if (raw.length <= MAX_CACHED_BYTES) {
    FILE_CACHE.delete(realTarget);
    FILE_CACHE.set(realTarget, file);
    // Oldest first: drop whatever has not been touched the longest
    while (FILE_CACHE.size > MAX_CACHED_FILES) {
      const oldest = FILE_CACHE.keys().next().value;
      if (oldest === undefined) break;
      FILE_CACHE.delete(oldest);
    }
  }
  return file;
}

/** RFC 9110 §13.1.2: a list of entity tags, or `*`, compared weakly. */
function ifNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  const value = Array.isArray(header) ? header.join(",") : header;
  if (!value) return false;
  const opaque = (tag: string): string => tag.trim().replace(/^W\//, "");
  return value
    .slice(0, 2048)
    .split(",")
    .some((tag) => tag.trim() === "*" || opaque(tag) === opaque(etag));
}

type SendJson = (res: ServerResponse, statusCode: number, body: unknown) => void;

/**
 * Serve the prebuilt offline frontend from `rootDir` (GET/HEAD only) with a strict CSP, a weak ETag answered with 304, and a year's immutable caching for content-hashed build output
 * (the page itself is `no-cache`, so it always names the current files). Blocks NUL
 * bytes, dot/`@` path segments (`.env`, `.git`, Synology `@eaDir`), traversal outside the root and
 * symlinks that resolve outside it.
 */
export async function serveStaticAsset(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  rootDir: string,
  sendJson: SendJson
): Promise<void> {
  if (method !== "GET" && method !== "HEAD") {
    sendJson(res, 405, { ok: false, errorCode: "METHOD_NOT_ALLOWED", message: "Static assets support GET/HEAD only" });
    return;
  }
  if (!fs.existsSync(rootDir)) {
    sendJson(res, 404, {
      ok: false,
      errorCode: "STATIC_ROOT_NOT_FOUND",
      message: "Frontend assets not built yet; REST API and /api/events SSE are online",
    });
    return;
  }

  const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (relPath.includes("\0")) {
    sendJson(res, 400, { ok: false, errorCode: "BAD_PATH", message: "Invalid path" });
    return;
  }
  if (relPath.split("/").some((seg) => seg.startsWith(".") || seg.startsWith("@"))) {
    sendJson(res, 404, { ok: false, errorCode: "ASSET_NOT_FOUND", message: `Asset not found: ${pathname}` });
    return;
  }

  const realRoot = await fsp.realpath(rootDir);
  const candidate = path.resolve(realRoot, relPath);
  if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${path.sep}`)) {
    sendJson(res, 403, { ok: false, errorCode: "PATH_TRAVERSAL_BLOCKED", message: "Forbidden static path" });
    return;
  }

  let targetFile = candidate;
  try {
    const stat = await fsp.stat(targetFile);
    if (stat.isDirectory()) {
      targetFile = path.join(targetFile, "index.html");
    }
    const realTarget = await fsp.realpath(targetFile);
    if (!realTarget.startsWith(`${realRoot}${path.sep}`) && realTarget !== realRoot) {
      sendJson(res, 403, { ok: false, errorCode: "SYMLINK_ESCAPE_BLOCKED", message: "Forbidden symlink target" });
      return;
    }

    const ext = path.extname(realTarget).toLowerCase();
    const { size, mtimeMs } = await fsp.stat(realTarget);
    const file = await loadFile(realTarget, size, mtimeMs);
    const headers: Record<string, string> = {
      ETag: file.etag,
      // A content-hashed file never changes under its URL; the page itself is checked every time
      "Cache-Control": HASHED_ASSET.test(path.relative(realRoot, realTarget).split(path.sep).join("/"))
        ? "public, max-age=31536000, immutable"
        : ext === ".html"
          ? "no-cache"
          : "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Content-Security-Policy": STATIC_CSP,
    };
    if (ifNoneMatch(req.headers["if-none-match"], file.etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    const body = file.raw;
    res.writeHead(200, {
      ...headers,
      "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
      "Content-Length": String(body.length),
    });
    if (method === "HEAD") {
      res.end();
    } else {
      res.end(body);
    }
  } catch {
    sendJson(res, 404, { ok: false, errorCode: "ASSET_NOT_FOUND", message: `Asset not found: ${pathname}` });
  }
}
