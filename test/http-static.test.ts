import assert from "node:assert/strict";
import fs from "node:fs";
import http, { type IncomingHttpHeaders } from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import zlib from "node:zlib";
import { serveStaticAsset } from "../src/http-static.ts";
import { tempDir } from "./helpers/temp-dir.ts";

/**
 * The static server on its own: a bare node:http server in front of serveStaticAsset, so each test sees the exact
 * bytes and headers on the wire (fetch would decode the body and hide what was sent).
 */

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

const BIG_JS = `export const rows = [${Array.from({ length: 400 }, (_, i) => `"row ${i}"`).join(",")}];\n`;
const BIG_CSS = `${Array.from({ length: 200 }, (_, i) => `.c${i} { color: oklch(60% 0.1 ${i}); }`).join("\n")}\n`;

let root = "";
let server: http.Server;
let port = 0;

function get(pathname: string, headers: Record<string, string> = {}, method = "GET"): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("static assets: compression, validators and caching", () => {
  before(async () => {
    root = tempDir("fengsui-static-");
    fs.mkdirSync(path.join(root, "assets"));
    fs.writeFileSync(path.join(root, "index.html"), `<!doctype html><html><body>${"<p>FengSui</p>".repeat(200)}</body></html>`);
    fs.writeFileSync(path.join(root, "assets", "app.4KCBECBA.js"), BIG_JS);
    fs.writeFileSync(path.join(root, "assets", "app.0123456789.css"), BIG_CSS);
    fs.writeFileSync(path.join(root, "assets", "tiny.js"), "export {};\n");
    fs.writeFileSync(path.join(root, "favicon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    fs.writeFileSync(path.join(root, "photo.png"), Buffer.alloc(4096, 7));
    server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://x").pathname;
      void serveStaticAsset(req, res, req.method ?? "GET", pathname, root, (r, code, body) => {
        r.writeHead(code, { "Content-Type": "application/json" });
        r.end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    port = typeof address === "object" && address ? address.port : 0;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("caches content-hashed build output for a year as immutable, everything else as before", async () => {
    assert.equal((await get("/assets/app.4KCBECBA.js")).headers["cache-control"], "public, max-age=31536000, immutable");
    assert.equal((await get("/assets/app.0123456789.css")).headers["cache-control"], "public, max-age=31536000, immutable");
    // No content hash in the name: the same URL may carry new bytes after an upgrade
    assert.equal((await get("/assets/tiny.js")).headers["cache-control"], "public, max-age=3600");
    assert.equal((await get("/favicon.svg")).headers["cache-control"], "public, max-age=3600");
    assert.equal((await get("/")).headers["cache-control"], "no-cache");
  });

  it("sends gzip to a client that accepts it, and the bytes decode to the file", async () => {
    const res = await get("/assets/app.4KCBECBA.js", { "Accept-Encoding": "gzip, deflate" });
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-encoding"], "gzip");
    assert.equal(res.headers.vary, "Accept-Encoding");
    assert.equal(res.headers["content-type"], "application/javascript; charset=utf-8");
    assert.equal(Number(res.headers["content-length"]), res.body.length);
    assert.ok(res.body.length < Buffer.byteLength(BIG_JS) / 2, "gzip actually shrinks the file");
    assert.equal(zlib.gunzipSync(res.body).toString("utf8"), BIG_JS);
    // Headers the console relies on are still there
    assert.match(String(res.headers["content-security-policy"]), /default-src 'self'/);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
  });

  it("prefers Brotli when the client offers it (browsers do over HTTPS)", async () => {
    const res = await get("/assets/app.0123456789.css", { "Accept-Encoding": "gzip, deflate, br, zstd" });
    assert.equal(res.headers["content-encoding"], "br");
    assert.equal(zlib.brotliDecompressSync(res.body).toString("utf8"), BIG_CSS);
  });

  it("sends the file as it is when the client asks for no encoding, refuses one with q=0, or the file is tiny or binary", async () => {
    const plain = await get("/assets/app.4KCBECBA.js");
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.equal(plain.body.toString("utf8"), BIG_JS);
    assert.equal(plain.headers.vary, "Accept-Encoding");

    const refused = await get("/assets/app.4KCBECBA.js", { "Accept-Encoding": "br;q=0, gzip;q=0" });
    assert.equal(refused.headers["content-encoding"], undefined);
    assert.equal(refused.body.toString("utf8"), BIG_JS);

    const gzipOnly = await get("/assets/app.4KCBECBA.js", { "Accept-Encoding": "br;q=0, gzip;q=0.5" });
    assert.equal(gzipOnly.headers["content-encoding"], "gzip");

    const tiny = await get("/assets/tiny.js", { "Accept-Encoding": "gzip, br" });
    assert.equal(tiny.headers["content-encoding"], undefined);
    assert.equal(tiny.body.toString("utf8"), "export {};\n");

    const png = await get("/photo.png", { "Accept-Encoding": "gzip, br" });
    assert.equal(png.headers["content-encoding"], undefined);
    assert.equal(png.headers.vary, undefined, "nothing to vary on: a PNG is never encoded");
    assert.equal(png.body.length, 4096);
  });

  it("answers a matching If-None-Match with 304 and no body, for any encoding of the same file", async () => {
    const first = await get("/", { "Accept-Encoding": "gzip" });
    const etag = first.headers.etag;
    assert.ok(etag && /^W\/"[A-Za-z0-9_-]{16,}"$/.test(etag), `weak validator, got ${String(etag)}`);
    // The identity and the gzip copy are the same resource: one validator for both
    assert.equal((await get("/")).headers.etag, etag);

    const revalidated = await get("/", { "If-None-Match": etag, "Accept-Encoding": "gzip" });
    assert.equal(revalidated.status, 304);
    assert.equal(revalidated.body.length, 0);
    assert.equal(revalidated.headers.etag, etag);
    assert.equal(revalidated.headers["cache-control"], "no-cache");
    assert.equal(revalidated.headers["content-encoding"], undefined);

    // A list, with the validator anywhere in it, or the wildcard
    assert.equal((await get("/", { "If-None-Match": `"other", ${etag}` })).status, 304);
    assert.equal((await get("/", { "If-None-Match": "*" })).status, 304);
    assert.equal((await get("/", { "If-None-Match": '"stale"' })).status, 200);
    assert.equal((await get("/", { "If-None-Match": etag }, "HEAD")).status, 304);
  });

  it("serves new bytes and a new validator once the file changes on disk", async () => {
    const file = path.join(root, "favicon.svg");
    const before = await get("/favicon.svg");
    fs.writeFileSync(file, "<svg xmlns='http://www.w3.org/2000/svg'><title>new</title></svg>");
    // The cache notices a change by size or modification time; make sure the time moves even on a coarse clock
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(file, later, later);
    const after = await get("/favicon.svg");
    assert.notEqual(after.headers.etag, before.headers.etag);
    assert.match(after.body.toString("utf8"), /<title>new<\/title>/);
    assert.equal((await get("/favicon.svg", { "If-None-Match": String(before.headers.etag) })).status, 200);
  });

  it("HEAD carries the same headers as GET and no body", async () => {
    const head = await get("/assets/app.4KCBECBA.js", { "Accept-Encoding": "gzip" }, "HEAD");
    const full = await get("/assets/app.4KCBECBA.js", { "Accept-Encoding": "gzip" });
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(head.headers["content-length"], full.headers["content-length"]);
    assert.equal(head.headers["content-encoding"], "gzip");
    assert.equal(head.headers.etag, full.headers.etag);
  });
});
