// Local HTTP harness for exercising the Cloudflare Worker without wrangler.
// Usage: node worker/test_server.mjs --db /path/to/test.db [--port 0]
// Prints "READY <port>" once listening.

import http from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import worker from "./index.js";
import { D1DatabaseShim } from "./d1-shim.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const MIME = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function argValue(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return fallback;
}

const dbPath = argValue("--db", path.join(ROOT, "futurebank.local-test.db"));
const port = Number(argValue("--port", "0"));
const publicDir = path.resolve(ROOT, argValue("--public", "public"));
const migrationsDir = path.join(ROOT, "migrations");

const db = new D1DatabaseShim(dbPath);

for (const name of existsSync(migrationsDir)
  ? (await import("node:fs")).readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()
  : []) {
  db.raw.exec(readFileSync(path.join(migrationsDir, name), "utf8"));
}

const ASSETS = {
  async fetch(request) {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(request.url).pathname);
    } catch {
      return new Response("Not found", { status: 404 });
    }
    const relative = pathname.replace(/^\/+/, "");
    const file = path.resolve(publicDir, relative);
    if (!file.startsWith(publicDir + path.sep)) return new Response("Not found", { status: 404 });
    try {
      const body = await readFile(file);
      const ext = path.extname(file).toLowerCase();
      return new Response(body, {
        status: 200,
        headers: { "content-type": MIME[ext] || "application/octet-stream" },
      });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  },
};

const env = {
  DB: db,
  ASSETS,
  PBKDF2_ITERATIONS: process.env.PBKDF2_ITERATIONS || "1000",
  FUTUREBANK_SECURE: process.env.FUTUREBANK_SECURE || "",
};

function headersFromNode(raw) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const host = req.headers.host || "127.0.0.1";
    const url = `http://${host}${req.url || "/"}`;
    const method = (req.method || "GET").toUpperCase();
    const init = { method, headers: headersFromNode(req.headers) };
    if (method !== "GET" && method !== "HEAD") init.body = body;
    const request = new Request(url, init);
    const response = await worker.fetch(request, env);

    res.statusCode = response.status;
    for (const [key, value] of response.headers) {
      if (key.toLowerCase() === "set-cookie") continue;
      res.setHeader(key, value);
    }
    const cookies =
      typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
    if (cookies.length) res.setHeader("set-cookie", cookies);

    const payload = method === "HEAD" || response.status === 204 ? null : Buffer.from(await response.arrayBuffer());
    res.end(payload);
  } catch (err) {
    console.error(err && err.stack ? err.stack : String(err));
    if (!res.headersSent) res.statusCode = 500;
    res.end("Internal test harness error");
  }
});

server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  process.stdout.write(`READY ${address.port}\n`);
});

function shutdown() {
  server.close(() => {
    try {
      db.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
