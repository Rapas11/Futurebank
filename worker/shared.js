// Shared helpers for the Futurebank Cloudflare Worker.

export const MAX_BODY = 4_000_000;
export const SESSION_COOKIE = "fb_session";
export const SESSION_DAYS = 7;
export const SUPPORTED_LANGUAGES = ["en", "es", "fr", "de", "vi", "th"];
export const SUPPORT_CATEGORIES = ["transfers", "cards", "account", "bills", "fraud", "other"];
export const RECOVERY_CODE_COUNT = 8;
export const DEFAULT_PBKDF2_ITERATIONS = 3000;
export const PRESENCE_WINDOW_MS = 75_000;
export const TYPING_WINDOW_MS = 6_000;
export const AVATAR_MAX_BYTES = 2_000_000;

export const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const CARD_BRANDS = ["visa", "mastercard", "amex", "discover", "other"];
export const CARD_BRAND_NAMES = {
  visa: "Visa",
  mastercard: "Mastercard",
  amex: "American Express",
  discover: "Discover",
  other: "Futurebank",
};

export const OFFERS = [
  {
    key: "corner-coffee",
    merchant: "Corner Coffee",
    description: "5% back on coffee runs, up to $10",
    mark: "CC",
    ink: "#a9611a",
    tint: "#fdf0e3",
  },
  {
    key: "metro-market",
    merchant: "Metro Market",
    description: "3% back on groceries, up to $25",
    mark: "MM",
    ink: "#1b5fa8",
    tint: "#eaf2fe",
  },
  {
    key: "summit-wireless",
    merchant: "Summit Wireless",
    description: "$20 back after 2 phone payments",
    mark: "SW",
    ink: "#5a45b8",
    tint: "#f0eefb",
  },
];

export const DEFAULT_BUDGETS = {
  Groceries: 65_000,
  Dining: 45_000,
  Shopping: 40_000,
  Transport: 25_000,
  Bills: 45_000,
};

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
    this.message = message;
  }
}

const textEncoder = new TextEncoder();

export function bytesToHex(bytes) {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export function hexToBytes(hex) {
  if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error("bad hex");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomBytes(n) {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

function randomIndex(max) {
  if (!Number.isInteger(max) || max < 1 || max > 0x1_0000_0000) {
    throw new Error("bad random range");
  }
  if (max <= 256) {
    const limit = 256 - (256 % max);
    const buf = new Uint8Array(1);
    for (;;) {
      crypto.getRandomValues(buf);
      if (buf[0] < limit) return buf[0] % max;
    }
  }
  const limit = 0x1_0000_0000 - (0x1_0000_0000 % max);
  const buf = new Uint8Array(4);
  const view = new DataView(buf.buffer);
  for (;;) {
    crypto.getRandomValues(buf);
    const value = view.getUint32(0);
    if (value < limit) return value % max;
  }
}

const TEMP_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function generateTempPassword() {
  const block = () =>
    Array.from({ length: 4 }, () => TEMP_ALPHABET[randomIndex(TEMP_ALPHABET.length)]).join("");
  return `FB-${block()}-${block()}`;
}

export function generateRecoveryCode() {
  return generateTempPassword();
}

export function normalizeRecoveryCode(value) {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/\s+/g, "").toUpperCase();
  if (!/^FB-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(cleaned)) return null;
  for (const ch of cleaned.replace(/-/g, "").replace(/^FB/, "")) {
    if (!TEMP_ALPHABET.includes(ch)) return null;
  }
  return cleaned;
}

export function newReference() {
  const a = 1000 + randomIndex(9000);
  const b = 100 + randomIndex(900);
  return `FB-${a}-${b}`;
}

export function newSessionToken() {
  return bytesToBase64Url(randomBytes(32));
}

export function newDecisionToken() {
  return bytesToBase64Url(randomBytes(12));
}

export async function tokenDigest(token) {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(token));
  return bytesToHex(new Uint8Array(digest));
}

export function resolveIterations(env) {
  const raw = env && env.PBKDF2_ITERATIONS;
  const n = typeof raw === "number" ? raw : parseInt(raw, 10);
  if (Number.isInteger(n) && n >= 1 && n <= 2_000_000) return n;
  if (typeof raw === "string" && raw.trim() !== "" && Number.isInteger(Number(raw)) && Number(raw) >= 1) {
    return Number(raw);
  }
  return DEFAULT_PBKDF2_ITERATIONS;
}

async function pbkdf2(password, salt, iterations) {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMaterial,
    256,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password, env) {
  const iterations = resolveIterations(env);
  const salt = randomBytes(16);
  const digest = await pbkdf2(password, salt, iterations);
  return `pbkdf2_sha256$${iterations}$${bytesToHex(salt)}$${bytesToHex(digest)}`;
}

export async function verifyPassword(password, stored) {
  try {
    if (typeof stored !== "string") return false;
    const parts = stored.split("$");
    if (parts.length !== 4) return false;
    const [scheme, iterationsText, saltHex, digestHex] = parts;
    if (scheme !== "pbkdf2_sha256") return false;
    if (!/^\d+$/.test(iterationsText)) return false;
    const iterations = parseInt(iterationsText, 10);
    if (!Number.isInteger(iterations) || iterations < 1 || iterations > 2_000_000) return false;
    const salt = hexToBytes(saltHex);
    const expected = hexToBytes(digestHex);
    if (expected.length !== 32) return false;
    const actual = await pbkdf2(password, salt, iterations);
    if (actual.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= actual[i] ^ expected[i];
    return diff === 0;
  } catch {
    return false;
  }
}

export function validatePassword(password) {
  const chars = Array.from(password);
  if (chars.length < 8) return "Use at least 8 characters.";
  if (chars.length > 128) return "Use 128 characters or fewer.";
  if (password.toLowerCase() === password || password.toUpperCase() === password) {
    return "Mix uppercase and lowercase letters.";
  }
  if (!/\d/.test(password)) return "Add at least one number.";
  return null;
}

// ------------------------------------------------------------------ time

export function iso(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function isoNow() {
  return iso(new Date());
}

export function addDaysIso(date, days) {
  return iso(new Date(date.getTime() + days * 86400_000));
}

export function addMonth(date) {
  const year = date.getUTCFullYear() + (date.getUTCMonth() === 11 ? 1 : 0);
  const month = date.getUTCMonth() === 11 ? 0 : date.getUTCMonth() + 1;
  const day = Math.min(date.getUTCDate(), 28);
  return new Date(Date.UTC(
    year, month, day,
    date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds(),
  ));
}

export function monthStartIso(now = new Date()) {
  return iso(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0)));
}

let lastSupportMicros = 0;

export function supportNow() {
  const base = Date.now() * 1000;
  const micros = Math.max(base + randomIndex(1000), lastSupportMicros + 1);
  lastSupportMicros = micros;
  return microsToSupportIso(micros);
}

export function microsToSupportIso(micros) {
  const ms = Math.floor(micros / 1000);
  const date = new Date(ms);
  const head = date.toISOString().slice(0, 19);
  const frac = String(micros % 1_000_000).padStart(6, "0");
  return `${head}.${frac}Z`;
}

export function supportTime(value) {
  if (typeof value !== "string" || !value) return null;
  const m = value.match(
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/,
  );
  if (!m) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed * 1000;
  }
  const [, day, time, frac, zone] = m;
  const base = Date.parse(`${day}T${time}${zone || "Z"}`);
  if (Number.isNaN(base)) return null;
  const micros = frac ? parseInt((frac + "000000").slice(0, 6), 10) : 0;
  return base * 1000 + micros;
}

export function amount2(cents) {
  const value = Math.trunc(Number(cents) || 0);
  const negative = value < 0;
  const abs = Math.abs(value);
  const dollars = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const rest = String(abs % 100).padStart(2, "0");
  return `${negative ? "-" : ""}${dollars}.${rest}`;
}

// --------------------------------------------------------------- cleaning

export function cleanText(value, label, maxLen = 120, required = false) {
  if (value === null || value === undefined) value = "";
  if (typeof value !== "string") throw new ApiError(400, `${label} must be text.`);
  value = value.trim();
  if (required && !value) throw new ApiError(400, `${label} is required.`);
  if (Array.from(value).length > maxLen) throw new ApiError(400, `${label} is too long.`);
  return value;
}

export function cleanEmail(value, required = true) {
  const email = cleanText(value, "Email", 160, required).toLowerCase();
  if (email && !EMAIL_RE.test(email)) throw new ApiError(400, "Enter a valid email address.");
  return email;
}

export function cleanInt(value, label, minimum = null, maximum = null) {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new ApiError(400, `${label} must be a whole number.`);
  }
  if (minimum !== null && value < minimum) throw new ApiError(400, `${label} is too low.`);
  if (maximum !== null && value > maximum) throw new ApiError(400, `${label} is too high.`);
  return value;
}

export function cleanIso(value, label = "Date") {
  if (value === null || value === undefined || value === "") return isoNow();
  if (typeof value !== "string") throw new ApiError(400, `${label} is invalid.`);
  let text = value.trim();
  if (!text) throw new ApiError(400, `${label} is invalid.`);
  // Python treats naive datetimes as UTC.
  if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/.test(text)) {
    text = `${text.replace(" ", "T")}Z`;
  }
  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) throw new ApiError(400, `${label} is invalid.`);
  return iso(new Date(parsed));
}

export function cleanLanguage(value, defaultValue = "en") {
  if (value === null || value === undefined) return defaultValue;
  if (!SUPPORTED_LANGUAGES.includes(value)) throw new ApiError(400, "Choose a supported language.");
  return value;
}

export function cleanLast4(value) {
  const raw = cleanText(value, "Last four digits", 8);
  const digits = raw.replace(/\D/g, "");
  if (digits.length !== 4) throw new ApiError(400, "Enter exactly four digits.");
  return digits;
}

export function cleanCardBrand(value) {
  const brand = cleanText(value, "Card brand", 20).toLowerCase();
  if (!CARD_BRANDS.includes(brand)) throw new ApiError(400, "Choose a supported card brand.");
  return brand;
}

export function cleanCardExpiry(value) {
  const text = cleanText(value, "Expiry", 5);
  if (!text) return "";
  if (!/^(0[1-9]|1[0-2])\/\d{2}$/.test(text)) throw new ApiError(400, "Enter the expiry as MM/YY.");
  return text;
}

export function newCardExpiry(years = 4) {
  const now = new Date();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const year = String((now.getUTCFullYear() + years) % 100).padStart(2, "0");
  return `${month}/${year}`;
}

function decodeBase64Strict(text) {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw new Error("bad base64");
  if (text.length % 4 !== 0) throw new Error("bad base64 padding");
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function startsWithBytes(raw, sig) {
  if (raw.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (raw[i] !== sig[i]) return false;
  return true;
}

export function decodeAvatar(value) {
  if (typeof value !== "string" || !value) throw new ApiError(400, "Choose a photo to upload.");
  const match = value.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) throw new ApiError(400, "Upload a JPEG, PNG or WebP photo.");
  const mime = match[1];
  let raw;
  try {
    raw = decodeBase64Strict(match[2].replace(/\s+/g, ""));
  } catch {
    throw new ApiError(400, "The photo could not be read.");
  }
  if (!raw.length) throw new ApiError(400, "The photo is empty.");
  if (raw.length > AVATAR_MAX_BYTES) throw new ApiError(413, "The photo must be smaller than 2 MB.");
  if (mime === "image/jpeg" && !startsWithBytes(raw, [0xff, 0xd8, 0xff])) {
    throw new ApiError(400, "The photo is not a valid JPEG image.");
  }
  if (mime === "image/png" && !startsWithBytes(raw, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    throw new ApiError(400, "The photo is not a valid PNG image.");
  }
  if (
    mime === "image/webp" &&
    !(startsWithBytes(raw, [0x52, 0x49, 0x46, 0x46]) &&
      raw.length >= 12 && raw[8] === 0x57 && raw[9] === 0x45 && raw[10] === 0x42 && raw[11] === 0x50)
  ) {
    throw new ApiError(400, "The photo is not a valid WebP image.");
  }
  return { mime, raw };
}

export function blobBytes(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

// ------------------------------------------------------------ D1 helpers

function normParam(p) {
  if (p === undefined) return null;
  return p;
}

export function prep(db, sql, params = []) {
  const stmt = db.prepare(sql);
  return stmt.bind(...params.map(normParam));
}

export async function all(db, sql, params = []) {
  const res = await prep(db, sql, params).all();
  return (res && res.results) || [];
}

export async function first(db, sql, params = []) {
  return await prep(db, sql, params).first();
}

export async function run(db, sql, params = []) {
  return await prep(db, sql, params).run();
}

export function stmt(db, sql, params = []) {
  return prep(db, sql, params);
}

export async function insertId(db, sql, params = []) {
  const res = await run(db, sql, params);
  const meta = (res && res.meta) || {};
  if (meta.last_row_id !== undefined && meta.last_row_id !== null) return Number(meta.last_row_id);
  const row = await first(db, "SELECT last_insert_rowid() AS id");
  return row ? Number(row.id) : null;
}

export async function audit(db, actorId, action, targetType, targetId, detail = "") {
  await run(
    db,
    "INSERT INTO audit_log (actor_id, action, target_type, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [actorId, action, targetType, targetId, detail, isoNow()],
  );
}

export function prepAudit(db, actorId, action, targetType, targetId, detail = "", now = null) {
  return prep(
    db,
    "INSERT INTO audit_log (actor_id, action, target_type, target_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [actorId, action, targetType, targetId, detail, now || isoNow()],
  );
}

export async function notify(db, userId, title, body, kind = "account") {
  await run(
    db,
    "INSERT INTO notifications (user_id, title, body, kind, created_at) VALUES (?, ?, ?, ?, ?)",
    [userId, title, body, kind, isoNow()],
  );
}

export function prepNotify(db, userId, title, body, kind = "account", now = null) {
  return prep(
    db,
    "INSERT INTO notifications (user_id, title, body, kind, created_at) VALUES (?, ?, ?, ?, ?)",
    [userId, title, body, kind, now || isoNow()],
  );
}

export async function heldCents(db, accountId) {
  const row = await first(
    db,
    "SELECT COALESCE(SUM(-amount_cents), 0) AS held FROM transactions WHERE account_id = ? AND status = 'pending' AND amount_cents < 0",
    [accountId],
  );
  return Math.max(0, Number((row && row.held) || 0));
}

export async function availableCents(db, accountId) {
  const row = await first(db, "SELECT balance_cents FROM accounts WHERE id = ?", [accountId]);
  if (!row) return 0;
  return Number(row.balance_cents) - (await heldCents(db, accountId));
}

export async function createPendingTransaction(
  db,
  accountId,
  description,
  category,
  amountCents,
  counterparty = "",
  createdBy = null,
  occurredAt = null,
  reference = null,
) {
  const now = occurredAt || isoNow();
  const ref = reference || newReference();
  const id = await insertId(
    db,
    "INSERT INTO transactions (account_id, description, category, amount_cents, status, occurred_at, reference, counterparty, created_by, created_at) " +
      "VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)",
    [accountId, String(description || "").slice(0, 100), category, amountCents, now, ref, counterparty, createdBy, now],
  );
  return { id, reference: ref };
}

export async function createMoneyRequest(db, opts) {
  const now = opts.created_at || isoNow();
  return await insertId(
    db,
    "INSERT INTO money_requests (user_id, kind, account_id, to_account_id, recipient_user_id, external_account_id, loan_id, amount_cents, points, description, category, counterparty, note, status, transaction_id, reference, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)",
    [
      opts.user_id,
      opts.kind,
      opts.account_id ?? null,
      opts.to_account_id ?? null,
      opts.recipient_user_id ?? null,
      opts.external_account_id ?? null,
      opts.loan_id ?? null,
      opts.amount_cents ?? 0,
      opts.points ?? 0,
      String(opts.description || "").slice(0, 100),
      opts.category ?? "General",
      opts.counterparty ?? "",
      opts.note ?? "",
      opts.transaction_id ?? null,
      opts.reference ?? "",
      now,
    ],
  );
}

export async function runDuePayments(db, userId) {
  const now = new Date();
  const nowStamp = iso(now);
  const due = await all(
    db,
    "SELECT * FROM scheduled_payments WHERE user_id = ? AND next_date <= ? ORDER BY next_date",
    [userId, nowStamp],
  );
  const processed = [];
  for (const item of due) {
    processed.push(item);
    const account = await first(
      db,
      "SELECT * FROM accounts WHERE id = ? AND user_id = ?",
      [item.account_id, userId],
    );
    if (!account || account.status !== "active" || account.type === "card") {
      await run(db, "UPDATE scheduled_payments SET next_date = ? WHERE id = ?", [
        addDaysIso(now, 1),
        item.id,
      ]);
      await notify(
        db, userId, "Scheduled payment paused",
        `${item.payee_name} could not be paid because the account is not available. We will try again tomorrow.`,
        "payment",
      );
      continue;
    }
    if ((await availableCents(db, account.id)) < item.amount_cents) {
      await run(db, "UPDATE scheduled_payments SET next_date = ? WHERE id = ?", [
        addDaysIso(now, 1),
        item.id,
      ]);
      await notify(
        db, userId, "Scheduled payment needs funds",
        `${item.payee_name} for ${amount2(item.amount_cents)} could not be paid. Add money and we will try again tomorrow.`,
        "payment",
      );
      continue;
    }
    const stamp = nowStamp;
    const description = `Scheduled payment to ${item.payee_name}`;
    const txn = await createPendingTransaction(
      db, account.id, description, "Bills", -item.amount_cents,
      item.payee_name, null, stamp,
    );
    await createMoneyRequest(db, {
      user_id: userId,
      kind: "scheduled",
      account_id: account.id,
      amount_cents: item.amount_cents,
      description,
      category: "Bills",
      counterparty: item.payee_name,
      transaction_id: txn.id,
      reference: txn.reference,
      created_at: stamp,
    });
    await notify(
      db, userId, "Scheduled payment pending",
      `${amount2(item.amount_cents)} to ${item.payee_name} from ${account.name} is processing.`,
      "payment",
    );
    if (item.cadence === "monthly") {
      const parsed = new Date(item.next_date);
      const base = Number.isNaN(parsed.getTime()) ? now : parsed;
      await run(db, "UPDATE scheduled_payments SET next_date = ? WHERE id = ?", [
        iso(addMonth(base)),
        item.id,
      ]);
    } else {
      await run(db, "DELETE FROM scheduled_payments WHERE id = ?", [item.id]);
    }
  }
  return processed;
}

export async function allocateLast4(db) {
  for (let i = 0; i < 100; i++) {
    const bytes = randomBytes(2);
    const candidate = String(((bytes[0] << 8) | bytes[1]) % 10000).padStart(4, "0");
    const taken = await first(
      db,
      "SELECT 1 AS taken FROM accounts WHERE last4 = ? AND status != 'closed'",
      [candidate],
    );
    if (!taken) return candidate;
  }
  throw new ApiError(503, "Could not allocate an account number. Try again.");
}

export async function newAccountNumber(db) {
  for (let i = 0; i < 100; i++) {
    const bytes = randomBytes(4);
    const value = bytes[0] * 0x1000000 + bytes[1] * 0x10000 + bytes[2] * 0x100 + bytes[3];
    const number = String(1_000_000_000 + (value % 9_000_000_000));
    const exists = await first(db, "SELECT 1 AS found FROM accounts WHERE account_number = ?", [number]);
    if (!exists) return number;
  }
  throw new ApiError(503, "Could not allocate an account number. Try again.");
}

export async function ensureAccountNumbers(db) {
  const rows = await all(
    db,
    "SELECT id FROM accounts WHERE account_number IS NULL OR account_number = ''",
  );
  for (const row of rows) {
    await run(db, "UPDATE accounts SET account_number = ? WHERE id = ?", [
      await newAccountNumber(db),
      row.id,
    ]);
  }
  await run(
    db,
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_number ON accounts(account_number) WHERE account_number != ''",
  );
}

export async function createRecoveryCodes(db, userId) {
  const now = isoNow();
  await run(db, "DELETE FROM admin_recovery_codes WHERE user_id = ?", [userId]);
  const codes = [];
  const hashes = new Set();
  for (let i = 0; i < RECOVERY_CODE_COUNT; i += 1) {
    let code;
    let hash;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      code = generateRecoveryCode();
      hash = await tokenDigest(code);
      if (!hashes.has(hash)) break;
    }
    hashes.add(hash);
    await run(
      db,
      "INSERT INTO admin_recovery_codes (user_id, code_hash, created_at) VALUES (?, ?, ?)",
      [userId, hash, now],
    );
    codes.push(code);
  }
  return codes;
}

export async function recoveryStatus(db, userId) {
  const row = await first(
    db,
    "SELECT COUNT(*) AS total, " +
      "COALESCE(SUM(CASE WHEN used_at IS NULL THEN 1 ELSE 0 END), 0) AS remaining, " +
      "MIN(created_at) AS generated_at, MAX(used_at) AS last_used_at " +
      "FROM admin_recovery_codes WHERE user_id = ?",
    [userId],
  );
  const total = Number((row && row.total) || 0);
  const remaining = Number((row && row.remaining) || 0);
  return {
    total,
    remaining,
    used: total - remaining,
    generatedAt: (row && row.generated_at) || null,
    lastUsedAt: (row && row.last_used_at) || null,
  };
}

export async function openEverydayChecking(db, userId) {
  const last4 = await allocateLast4(db);
  const accountNumber = await newAccountNumber(db);
  const now = isoNow();
  const id = await insertId(
    db,
    "INSERT INTO accounts (user_id, name, type, last4, account_number, balance_cents, " +
      "credit_limit_cents, status, cardholder_name, card_brand, card_expiry, meta, " +
      "created_at, updated_at) VALUES (?, 'Everyday Checking', 'checking', ?, ?, 0, 0, " +
      "'active', '', '', '', '', ?, ?)",
    [userId, last4, accountNumber, now, now],
  );
  return await first(db, "SELECT * FROM accounts WHERE id = ?", [id]);
}

export function cleanSupportCategory(value, defaultValue = "other") {
  if (value === null || value === undefined || value === "") return defaultValue;
  if (typeof value !== "string") throw new ApiError(400, "Choose a support topic.");
  const category = value.trim().toLowerCase();
  if (!SUPPORT_CATEGORIES.includes(category)) throw new ApiError(400, "Choose a support topic.");
  return category;
}

export function cleanFaqTranslations(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "Add the question and answer in every language.");
  }
  const out = {};
  for (const lang of SUPPORTED_LANGUAGES) {
    const entry = value[lang];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ApiError(400, `Add the question and answer for ${lang}.`);
    }
    out[lang] = {
      q: cleanText(entry.q, `Question (${lang})`, 180, true),
      a: cleanText(entry.a, `Answer (${lang})`, 2400, true),
    };
  }
  return out;
}

export function faqJson(row) {
  let translations = {};
  try {
    const parsed = JSON.parse(row.translations || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) translations = parsed;
  } catch {
    translations = {};
  }
  return {
    id: row.id,
    category: row.category,
    popular: Boolean(row.popular),
    sortOrder: Number(row.sort_order),
    enabled: Boolean(row.enabled),
    translations,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function createCardAccount(db, userId, brand, cardholder, limitCents, name = "") {
  const last4 = await allocateLast4(db);
  const accountNumber = await newAccountNumber(db);
  const now = isoNow();
  const label = CARD_BRAND_NAMES[brand] || "Futurebank";
  return await insertId(
    db,
    "INSERT INTO accounts (user_id, name, type, last4, account_number, balance_cents, credit_limit_cents, status, cardholder_name, card_brand, card_expiry, meta, created_at, updated_at) " +
      "VALUES (?, ?, 'card', ?, ?, 0, ?, 'active', ?, ?, ?, '', ?, ?)",
    [
      userId, name || `${label} card`, last4, accountNumber, limitCents,
      cardholder, brand, newCardExpiry(), now, now,
    ],
  );
}

// ---------------------------------------------------------------- mappers

export function userJson(row) {
  if (!row) return null;
  const data = {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    role: row.role,
    status: row.status,
    mustChangePassword: Boolean(row.must_change_password),
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
  for (const [field, key] of [
    ["addressLine", "address_line"],
    ["city", "city"],
    ["state", "state"],
    ["zip", "zip"],
  ]) {
    if (key in row) data[field] = row[key];
  }
  if ("hide_balances" in row) data.hideBalances = Boolean(row.hide_balances);
  if ("activity_alerts" in row) data.activityAlerts = Boolean(row.activity_alerts);
  if ("reward_points" in row) data.rewardPoints = row.reward_points;
  if ("savings_goal_cents" in row) data.savingsGoalCents = row.savings_goal_cents;
  if ("language" in row) data.language = row.language;
  if ("avatar_mime" in row) data.hasAvatar = Boolean(row.avatar_mime);
  if ("avatar_updated_at" in row) data.avatarUpdatedAt = row.avatar_updated_at;
  if ("pin_hash" in row) {
    data.pinSet = Boolean(row.pin_hash);
    data.pinLockedUntil = row.pin_locked_until;
  }
  return data;
}

export function payeeJson(row) {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    accountRef: row.account_ref,
    autopay: Boolean(row.autopay),
    createdAt: row.created_at,
  };
}

export function scheduledJson(row) {
  return {
    id: row.id,
    accountId: row.account_id,
    payeeId: row.payee_id,
    payeeName: row.payee_name,
    amountCents: row.amount_cents,
    nextDate: row.next_date,
    cadence: row.cadence,
  };
}

export function notificationJson(row) {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    kind: row.kind,
    read: Boolean(row.read_at),
    createdAt: row.created_at,
  };
}

export function depositJson(row) {
  const data = {
    id: row.id,
    accountId: row.account_id,
    amountCents: row.amount_cents,
    checkNumber: row.check_number,
    senderName: row.sender_name,
    status: row.status,
    createdAt: row.created_at,
    reviewedAt: row.reviewed_at,
  };
  if ("account_name" in row) {
    data.accountName = row.account_name;
    data.accountLast4 = row.account_last4;
  }
  if ("owner_name" in row) data.ownerName = row.owner_name;
  if ("owner_email" in row) data.ownerEmail = row.owner_email;
  return data;
}

export function externalJson(row) {
  return {
    id: row.id,
    bankName: row.bank_name,
    accountLast4: row.account_last4,
    nickname: row.nickname,
    createdAt: row.created_at,
  };
}

export function budgetJson(row) {
  return { category: row.category, limitCents: row.limit_cents };
}

export function cardRequestJson(row) {
  const data = {
    id: row.id,
    brand: row.brand,
    cardholderName: row.cardholder_name,
    status: row.status,
    accountId: row.account_id,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
  if ("owner_name" in row) {
    data.ownerName = row.owner_name;
    data.ownerEmail = row.owner_email;
  }
  if ("account_last4" in row) data.accountLast4 = row.account_last4;
  return data;
}

export function wireJson(row, full = false) {
  const data = {
    id: row.id,
    accountId: row.account_id,
    recipientName: row.recipient_name,
    bankName: row.bank_name,
    routingNumber: row.routing_number,
    accountLast4: row.account_last4,
    amountCents: row.amount_cents,
    memo: row.memo,
    status: row.status,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
  for (const [field, key] of [
    ["accountType", "account_type"],
    ["recipientAddress", "recipient_address"],
    ["swiftCode", "swift_code"],
    ["purpose", "purpose"],
  ]) {
    if (key in row) data[field] = row[key];
  }
  if (full) {
    data.accountNumber = row.account_number;
    if ("transaction_id" in row) data.transactionId = row.transaction_id;
  }
  if ("account_name" in row) {
    data.accountName = row.account_name;
    data.accountLast4 = row.account_last4;
  }
  if ("owner_name" in row) {
    data.ownerName = row.owner_name;
    data.ownerEmail = row.owner_email;
  }
  return data;
}

export function beneficiaryJson(row) {
  return {
    id: row.id,
    name: row.name,
    bankName: row.bank_name,
    accountType: row.account_type,
    address: row.address,
    routingNumber: row.routing_number,
    accountNumber: row.account_number,
    accountLast4: row.account_last4,
    swiftCode: row.swift_code,
    createdAt: row.created_at,
  };
}

export function redemptionJson(row) {
  return {
    id: row.id,
    points: row.points,
    amountCents: row.amount_cents,
    accountId: row.account_id,
    createdAt: row.created_at,
  };
}

export function loanJson(row) {
  const data = {
    id: row.id,
    accountId: row.account_id,
    principalCents: row.principal_cents,
    balanceCents: row.balance_cents,
    termMonths: row.term_months,
    monthlyPaymentCents: row.monthly_payment_cents,
    purpose: row.purpose,
    status: row.status,
    createdAt: row.created_at,
    approvedAt: row.approved_at,
    nextDueAt: row.next_due_at,
  };
  if ("account_name" in row) {
    data.accountName = row.account_name;
    data.accountLast4 = row.account_last4;
  }
  if ("owner_name" in row) {
    data.ownerName = row.owner_name;
    data.ownerEmail = row.owner_email;
  }
  return data;
}

export function moneyRequestJson(row) {
  const data = {
    id: row.id,
    userId: row.user_id,
    kind: row.kind,
    accountId: row.account_id,
    toAccountId: row.to_account_id,
    recipientUserId: row.recipient_user_id,
    externalAccountId: row.external_account_id,
    loanId: row.loan_id,
    amountCents: row.amount_cents,
    points: row.points,
    description: row.description,
    category: row.category,
    counterparty: row.counterparty,
    note: row.note,
    status: row.status,
    transactionId: row.transaction_id,
    reference: row.reference,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
  for (const [key, field] of [
    ["owner_name", "ownerName"],
    ["owner_email", "ownerEmail"],
    ["account_name", "accountName"],
    ["account_last4", "accountLast4"],
    ["to_account_name", "toAccountName"],
    ["to_account_last4", "toAccountLast4"],
    ["recipient_name", "recipientName"],
    ["recipient_email", "recipientEmail"],
    ["external_bank_name", "externalBankName"],
    ["external_account_last4", "externalAccountLast4"],
    ["loan_principal_cents", "loanPrincipalCents"],
    ["loan_balance_cents", "loanBalanceCents"],
  ]) {
    if (key in row) data[field] = row[key];
  }
  return data;
}

export const MONEY_REQUEST_SELECT =
  "SELECT m.*, u.name AS owner_name, u.email AS owner_email, " +
  "a.name AS account_name, a.last4 AS account_last4, " +
  "ta.name AS to_account_name, ta.last4 AS to_account_last4, " +
  "ru.name AS recipient_name, ru.email AS recipient_email, " +
  "ea.bank_name AS external_bank_name, ea.account_last4 AS external_account_last4, " +
  "l.principal_cents AS loan_principal_cents, l.balance_cents AS loan_balance_cents " +
  "FROM money_requests m " +
  "JOIN users u ON u.id = m.user_id " +
  "LEFT JOIN accounts a ON a.id = m.account_id " +
  "LEFT JOIN accounts ta ON ta.id = m.to_account_id " +
  "LEFT JOIN users ru ON ru.id = m.recipient_user_id " +
  "LEFT JOIN external_accounts ea ON ea.id = m.external_account_id " +
  "LEFT JOIN loans l ON l.id = m.loan_id ";

export function loginJson(row) {
  return { id: row.id, ip: row.ip, occurredAt: row.occurred_at };
}

export function sessionJson(row, currentHash) {
  return {
    id: row.token_hash.slice(0, 12),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    current: Boolean(currentHash && row.token_hash === currentHash),
  };
}

export function accountJson(row) {
  const data = {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    type: row.type,
    last4: row.last4,
    accountNumber: row.account_number,
    balanceCents: row.balance_cents,
    creditLimitCents: row.credit_limit_cents,
    status: row.status,
    meta: row.meta,
    cardholderName: row.cardholder_name,
    cardBrand: row.card_brand,
    cardExpiry: row.card_expiry,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if ("owner_name" in row) {
    data.ownerName = row.owner_name;
    data.ownerEmail = row.owner_email;
  }
  return data;
}

export function txnJson(row) {
  const data = {
    id: row.id,
    accountId: row.account_id,
    description: row.description,
    category: row.category,
    amountCents: row.amount_cents,
    status: row.status,
    occurredAt: row.occurred_at,
    reference: row.reference,
    counterparty: row.counterparty,
    createdAt: row.created_at,
  };
  if ("account_name" in row) {
    data.accountName = row.account_name;
    data.accountLast4 = row.account_last4;
  }
  if ("owner_name" in row) data.ownerName = row.owner_name;
  return data;
}

export function auditJson(row) {
  return {
    id: row.id,
    actorName: "actor_name" in row ? row.actor_name : null,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    detail: row.detail,
    createdAt: row.created_at,
  };
}

export function supportAttachmentJson(row) {
  if (!row || !row.attachment_data) return null;
  const mime = row.attachment_mime || "application/octet-stream";
  return {
    name: row.attachment_name || "attachment",
    mime,
    dataUrl: `data:${mime};base64,${row.attachment_data}`,
  };
}

export function supportJson(row, replies = [], typingMap = null) {
  const customerRead = "customer_read_at" in row ? row.customer_read_at : null;
  const supportRead = "support_read_at" in row ? row.support_read_at : null;
  const readAt = (author, created) => {
    const marker = author === "customer" ? supportRead : customerRead;
    const markerAt = supportTime(marker);
    const createdAt = supportTime(created);
    if (markerAt !== null && createdAt !== null && markerAt >= createdAt) return marker;
    return null;
  };
  const messages = [
    {
      author: "customer",
      body: row.body,
      createdAt: row.created_at,
      readAt: readAt("customer", row.created_at),
      auto: false,
      attachment: supportAttachmentJson(row),
    },
  ];
  for (const reply of replies) {
    messages.push({
      author: reply.author,
      body: reply.body,
      createdAt: reply.created_at,
      readAt: readAt(reply.author, reply.created_at),
      auto: Boolean(reply.is_auto),
      attachment: supportAttachmentJson(reply),
    });
  }
  const isTyping = (author) => Boolean(typingMap && typingMap.has(`${row.id}:${author}`));
  const data = {
    id: row.id,
    subject: row.subject,
    body: row.body,
    status: row.status,
    category: "category" in row && row.category ? row.category : "other",
    reply: row.reply,
    messages,
    createdAt: row.created_at,
    repliedAt: row.replied_at,
    customerReadAt: customerRead,
    supportReadAt: supportRead,
    humanRequested: Boolean(row.human_requested),
    typing: {
      customer: isTyping("customer"),
      support: isTyping("support"),
    },
  };
  if ("owner_name" in row) data.ownerName = row.owner_name;
  if ("owner_email" in row) data.ownerEmail = row.owner_email;
  return data;
}

export function supportUnread(row, payload, side) {
  const wanted = side === "customer" ? "support" : "customer";
  return payload.messages.filter((m) => m.author === wanted && !m.readAt).length;
}

export async function supportLatest(db, ticketId, author) {
  const stamps = [];
  if (author === "customer") {
    const firstRow = await first(db, "SELECT created_at FROM support_messages WHERE id = ?", [ticketId]);
    if (firstRow) stamps.push(firstRow.created_at);
  }
  const replies = await all(
    db,
    "SELECT created_at FROM support_replies WHERE ticket_id = ? AND author = ?",
    [ticketId, author],
  );
  for (const r of replies) stamps.push(r.created_at);
  let best = null;
  let bestMicros = null;
  for (const stamp of stamps) {
    const micros = supportTime(stamp);
    if (micros === null) continue;
    if (bestMicros === null || micros > bestMicros || (micros === bestMicros && stamp > best)) {
      best = stamp;
      bestMicros = micros;
    }
  }
  return best;
}

export async function supportApplyRead(db, ticketId, side, through = null) {
  const column = side === "customer" ? "customer_read_at" : "support_read_at";
  const other = side === "customer" ? "support" : "customer";
  const row = await first(db, "SELECT * FROM support_messages WHERE id = ?", [ticketId]);
  if (!row) return null;
  const existing = row[column];
  const existingAt = supportTime(existing);
  const latest = await supportLatest(db, ticketId, other);
  const latestAt = supportTime(latest);
  if (latestAt === null) return existing;
  let target = through !== null && through !== undefined ? supportTime(through) : latestAt;
  if (target === null || target > latestAt) target = latestAt;
  if (existingAt !== null && existingAt >= target) return existing;
  const marker = microsToSupportIso(target);
  await run(db, `UPDATE support_messages SET ${column} = ? WHERE id = ?`, [marker, ticketId]);
  return marker;
}

export async function typingMapFor(db, nowMs = Date.now()) {
  const rows = await all(
    db,
    "SELECT ticket_id, author FROM typing WHERE updated_at >= ?",
    [nowMs - TYPING_WINDOW_MS],
  );
  const set = new Set();
  for (const r of rows) set.add(`${r.ticket_id}:${r.author}`);
  return set;
}

export async function markTyping(db, ticketId, author) {
  await run(
    db,
    "INSERT INTO typing (ticket_id, author, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(ticket_id, author) DO UPDATE SET updated_at = excluded.updated_at",
    [ticketId, author, Date.now()],
  );
}
