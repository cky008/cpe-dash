import fs from "node:fs";
import http from "node:http";
import path from "node:path";

/** Serve only the built, static browser demo on an ephemeral loopback port.
 * The demo runs its router and its services in the page itself. */
export async function serveDemoAssets(): Promise<http.Server> {
  const root = path.resolve(import.meta.dirname, "..", "dist", "demo");
  const types: Readonly<Record<string, string>> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".txt": "text/plain", ".png": "image/png", ".webmanifest": "application/manifest+json", ".woff2": "font/woff2" };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://demo.invalid");
    const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const file = path.join(root, name);
    const mime = types[path.extname(name)];
    if (!/^(?:assets\/)?[\w.-]+$/.test(name) || !mime || !fs.existsSync(file) || !fs.lstatSync(file).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": mime });
    res.end(fs.readFileSync(file));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server;
}
