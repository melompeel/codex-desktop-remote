import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";

const assets = {
  "index.html": "text/html; charset=utf-8",
  "app.js": "text/javascript; charset=utf-8",
  "app.css": "text/css; charset=utf-8",
  "sw.js": "text/javascript; charset=utf-8",
  "manifest.webmanifest": "application/manifest+json",
  "icon.png": "image/png",
};

export function registerWebAssets(app: FastifyInstance): void {
  for (const [file, type] of Object.entries(assets)) {
    app.get(file === "index.html" ? "/" : "/" + file, async (_, reply) => {
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Referrer-Policy", "no-referrer");
      reply.header("Content-Security-Policy", [
        "default-src 'none'", "script-src 'self'", "style-src 'self'",
        "img-src 'self' blob:", "connect-src 'self'", "manifest-src 'self'",
        "worker-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
      ].join("; "));
      return reply.type(type).send(await readFile(new URL("../../dist/web/" + file, import.meta.url)));
    });
  }
}
