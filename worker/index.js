import {
  ApiError,
  MAX_BODY,
  SESSION_COOKIE,
  SESSION_DAYS,
  PRESENCE_WINDOW_MS,
  isoNow,
  iso,
  newSessionToken,
  tokenDigest,
} from "./shared.js";
import { handleApi } from "./api.js";

const STATIC_FILES = new Set([
  "styles.css", "app.js", "i18n.js", "auth.css", "auth.js",
  "signup.js", "setup.js", "admin.css", "admin.js", "home.css",
  "editorial.css", "theme.js",
  "fonts/dm-sans-latin.woff2", "fonts/dm-sans-latin-ext.woff2",
  "fonts/instrument-serif-normal-latin.woff2",
  "fonts/instrument-serif-normal-latin-ext.woff2",
  "fonts/instrument-serif-italic-latin.woff2",
  "fonts/instrument-serif-italic-latin-ext.woff2",
]);
const PAGE_FILES = new Set([
  "index.html", "login.html", "signup.html", "admin.html", "admin-setup.html", "home.html",
]);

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

const CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
  "script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; " +
  "frame-ancestors 'self'";

function mimeFor(name) {
  const dot = name.lastIndexOf(".");
  return MIME[name.slice(dot).toLowerCase()] || "application/octet-stream";
}

function withCharset(ctype) {
  if (!ctype) return "text/plain; charset=utf-8";
  if (/charset=/i.test(ctype)) return ctype;
  if (ctype.startsWith("text/") || ctype === "application/javascript" || ctype === "application/json") {
    return `${ctype}; charset=utf-8`;
  }
  return ctype;
}

export class Ctx {
  constructor(request, env) {
    this.request = request;
    this.env = env;
    this.db = env.DB;
    const url = new URL(request.url);
    this.url = url;
    this.method = request.method.toUpperCase();
    let path;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      path = url.pathname;
    }
    if (path !== "/") path = path.replace(/\/+$/, "");
    this.path = path;
    this.query = {};
    for (const [k, v] of url.searchParams) this.query[k] = v;
    this.secure =
      url.protocol === "https:" ||
      request.headers.get("x-forwarded-proto") === "https" ||
      env.FUTUREBANK_SECURE === "1";
    const cfIp = request.headers.get("cf-connecting-ip");
    const forwarded = request.headers.get("x-forwarded-for");
    this.ip = (cfIp || (forwarded ? forwarded.split(",")[0].trim() : "") || "127.0.0.1").trim();
    this._currentUserPromise = null;
  }

  commonHeaders(headers = new Headers()) {
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("X-Frame-Options", "SAMEORIGIN");
    headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    headers.set("Content-Security-Policy", CSP);
    if (this.secure) {
      headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    return headers;
  }

  json(status, payload, opts = {}) {
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    const headers = this.commonHeaders();
    headers.set("Content-Type", "application/json; charset=utf-8");
    headers.set("Cache-Control", "no-store");
    headers.set("Content-Length", String(bytes.byteLength));
    if (opts.cookie) headers.append("Set-Cookie", opts.cookie);
    const body = this.method === "HEAD" || status === 204 ? null : bytes;
    return new Response(body, { status, headers });
  }

  error(status, message) {
    return this.json(status, { error: message });
  }

  redirect(location) {
    const headers = this.commonHeaders();
    headers.set("Location", location);
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("Cache-Control", "no-store");
    headers.set("Content-Length", "0");
    return new Response(null, { status: 303, headers });
  }

  download(filename, content, ctype = "text/csv; charset=utf-8") {
    const bytes = new TextEncoder().encode(content);
    const headers = this.commonHeaders();
    headers.set("Content-Type", ctype);
    headers.set("Content-Disposition", `attachment; filename="${filename}"`);
    headers.set("Cache-Control", "no-store");
    headers.set("Content-Length", String(bytes.byteLength));
    const body = this.method === "HEAD" ? null : bytes;
    return new Response(body, { status: 200, headers });
  }

  image(bytes, mime, status = 200) {
    const headers = this.commonHeaders();
    headers.set("Content-Type", mime);
    headers.set("Cache-Control", "no-store");
    headers.set("Content-Disposition", "inline");
    headers.set("Content-Length", String(bytes.byteLength));
    return new Response(this.method === "HEAD" ? null : bytes, { status, headers });
  }

  async serveFile(name, status = 200) {
    if (!STATIC_FILES.has(name) && !PAGE_FILES.has(name)) throw new ApiError(404, "Not found.");
    let asset;
    try {
      const assetUrl = new URL(`/${name}`, this.url.origin);
      asset = await this.env.ASSETS.fetch(new Request(assetUrl.toString(), { method: "GET" }));
    } catch {
      throw new ApiError(404, "Not found.");
    }
    if (!asset || !asset.ok) throw new ApiError(404, "Not found.");
    const buf = new Uint8Array(await asset.arrayBuffer());
    let ctype = asset.headers.get("content-type") || mimeFor(name);
    ctype = withCharset(ctype);
    const headers = this.commonHeaders();
    headers.set("Content-Type", ctype);
    headers.set("Cache-Control", "no-store");
    headers.set("Content-Length", String(buf.byteLength));
    const body = this.method === "HEAD" ? null : buf;
    return new Response(body, { status, headers });
  }

  cookie(name) {
    const raw = this.request.headers.get("cookie");
    if (!raw) return null;
    for (const part of raw.split(";")) {
      const idx = part.indexOf("=");
      if (idx < 0) continue;
      const key = part.slice(0, idx).trim();
      if (key === name) return part.slice(idx + 1).trim();
    }
    return null;
  }

  sessionCookie(token) {
    const parts = [
      `${SESSION_COOKIE}=${token}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Strict",
      `Max-Age=${SESSION_DAYS * 86400}`,
    ];
    if (this.secure) parts.push("Secure");
    return parts.join("; ");
  }

  clearCookie() {
    const parts = [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=0"];
    if (this.secure) parts.push("Secure");
    return parts.join("; ");
  }

  checkOrigin() {
    const origin = this.request.headers.get("origin");
    if (!origin) return;
    const host = this.request.headers.get("host") || this.url.host;
    let originHost = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = null;
    }
    if (originHost !== host) throw new ApiError(403, "Cross-origin request blocked.");
  }

  async readJson() {
    const clHeader = this.request.headers.get("content-length");
    let length = 0;
    if (clHeader !== null && clHeader !== undefined && clHeader !== "") {
      if (!/^\d+$/.test(clHeader)) throw new ApiError(400, "Invalid request body.");
      length = parseInt(clHeader, 10);
    }
    if (length > MAX_BODY) throw new ApiError(413, "Request is too large.");
    if (clHeader !== null && length <= 0) return {};
    const buf = new Uint8Array(await this.request.arrayBuffer());
    if (buf.byteLength > MAX_BODY) throw new ApiError(413, "Request is too large.");
    if (buf.byteLength === 0) return {};
    let payload;
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf));
    } catch {
      throw new ApiError(400, "Send valid JSON.");
    }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      throw new ApiError(400, "Send a JSON object.");
    }
    return payload;
  }

  async _currentUserUncached() {
    const token = this.cookie(SESSION_COOKIE);
    if (!token) return null;
    const digest = await tokenDigest(token);
    const res = await this.db
      .prepare(
        "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id " +
          "WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'active'",
      )
      .bind(digest, isoNow())
      .first();
    return res || null;
  }

  async currentUser() {
    if (!this._currentUserPromise) this._currentUserPromise = this._currentUserUncached();
    return await this._currentUserPromise;
  }

  async adminExists() {
    const row = await this.db
      .prepare("SELECT 1 AS found FROM users WHERE role = 'admin' LIMIT 1")
      .first();
    return Boolean(row);
  }

  async touchPresence(userId) {
    // Presence only needs refreshing well inside the online window, so avoid
    // rewriting the row on every authenticated poll.
    const now = Date.now();
    await this.db
      .prepare(
        "INSERT INTO presence (user_id, last_seen) VALUES (?, ?) " +
          "ON CONFLICT(user_id) DO UPDATE SET last_seen = excluded.last_seen " +
          "WHERE last_seen <= ?",
      )
      .bind(userId, now, now - Math.min(30_000, Math.floor(PRESENCE_WINDOW_MS / 2)))
      .run();
  }

  async requireUser(role = null) {
    const user = await this.currentUser();
    if (!user) throw new ApiError(401, "Sign in to continue.");
    if (role && user.role !== role) throw new ApiError(403, "You do not have access to this area.");
    await this.touchPresence(user.id);
    return user;
  }

  async supportAgentOnline() {
    const row = await this.db
      .prepare(
        "SELECT 1 AS online FROM presence p JOIN users u ON u.id = p.user_id " +
          "WHERE u.role = 'admin' AND u.status = 'active' AND p.last_seen >= ? LIMIT 1",
      )
      .bind(Date.now() - PRESENCE_WINDOW_MS)
      .first();
    return Boolean(row);
  }

  async startSession(db, userId) {
    const token = newSessionToken();
    const digest = await tokenDigest(token);
    const now = new Date();
    await db
      .prepare("DELETE FROM sessions WHERE expires_at <= ?")
      .bind(iso(now))
      .run();
    await db
      .prepare(
        "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      )
      .bind(digest, userId, iso(now), iso(new Date(now.getTime() + SESSION_DAYS * 86400_000)))
      .run();
    return token;
  }
}

async function handlePage(c) {
  const { method, path } = c;
  if (method !== "GET" && method !== "HEAD") throw new ApiError(405, "Method not allowed.");

  if (path === "/" || path === "/index.html") {
    const user = await c.currentUser();
    if (!user) return await c.serveFile("home.html");
    if (user.role === "admin") return c.redirect("/admin");
    return await c.serveFile("index.html");
  }

  if (path === "/home.html") {
    const user = await c.currentUser();
    if (user) return c.redirect(user.role === "admin" ? "/admin" : "/");
    return await c.serveFile("home.html");
  }

  if (path === "/login") {
    const user = await c.currentUser();
    if (user) return c.redirect(user.role === "admin" ? "/admin" : "/");
    return await c.serveFile("login.html");
  }

  if (path === "/admin/setup") {
    if (await c.adminExists()) return c.redirect("/admin/login");
    return await c.serveFile("admin-setup.html");
  }

  if (path === "/admin/login") {
    if (!(await c.adminExists())) return c.redirect("/admin/setup");
    const user = await c.currentUser();
    if (user) return c.redirect(user.role === "admin" ? "/admin" : "/");
    return await c.serveFile("login.html");
  }

  if (path === "/signup") {
    const user = await c.currentUser();
    if (user) return c.redirect(user.role === "admin" ? "/admin" : "/");
    return await c.serveFile("signup.html");
  }

  if (path === "/admin") {
    const user = await c.currentUser();
    if (!user || user.role !== "admin") return c.redirect("/admin/login");
    return await c.serveFile("admin.html");
  }

  if (path === "/admin.html") return c.redirect("/admin");

  if (path === "/favicon.ico") {
    const headers = c.commonHeaders();
    return new Response(null, { status: 204, headers });
  }

  const name = path.replace(/^\/+/, "");
  if (STATIC_FILES.has(name)) return await c.serveFile(name);
  if (PAGE_FILES.has(name)) throw new ApiError(404, "Not found.");
  throw new ApiError(404, "Not found.");
}

export default {
  async fetch(request, env) {
    const c = new Ctx(request, env);
    try {
      if (c.path.startsWith("/api/")) {
        if (c.method === "POST" || c.method === "PATCH" || c.method === "DELETE") c.checkOrigin();
        return await handleApi(c);
      }
      return await handlePage(c);
    } catch (err) {
      if (err instanceof ApiError) return c.error(err.status, err.message);
      console.error(err && err.stack ? err.stack : String(err));
      return c.error(500, "Something went wrong on the server.");
    }
  },
};
