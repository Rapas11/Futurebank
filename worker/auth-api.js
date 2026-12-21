import {
  ApiError,
  DEFAULT_BUDGETS,
  SESSION_COOKIE,
  cleanEmail,
  cleanLanguage,
  cleanText,
  first,
  insertId,
  iso,
  isoNow,
  run,
  audit,
  notify,
  generateTempPassword,
  hashPassword,
  verifyPassword,
  validatePassword,
  tokenDigest,
  userJson,
} from "./shared.js";

export async function login(ctx) {
  const data = await ctx.readJson();
  const email = cleanEmail(data.email, true);
  const password = data.password;
  if (typeof password !== "string" || !password) throw new ApiError(400, "Enter your password.");

  const db = ctx.db;
  const key = `${ctx.ip}:${email}`;
  const cutoff = Date.now() - 600_000;
  await run(db, "DELETE FROM login_failures WHERE throttle_key = ? AND attempted_at <= ?", [key, cutoff]);
  const counted = await first(
    db,
    "SELECT COUNT(*) AS total FROM login_failures WHERE throttle_key = ? AND attempted_at > ?",
    [key, cutoff],
  );
  if (Number((counted && counted.total) || 0) >= 5) {
    throw new ApiError(429, "Too many sign-in attempts. Try again in a few minutes.");
  }

  const user = await first(db, "SELECT * FROM users WHERE email = ?", [email]);
  if (!user || !(await verifyPassword(password, user.password_hash))) {
    await run(db, "INSERT INTO login_failures (throttle_key, attempted_at) VALUES (?, ?)", [key, Date.now()]);
    throw new ApiError(401, "Email or password is incorrect.");
  }
  if (user.status !== "active") throw new ApiError(403, "This account is suspended. Contact support.");
  await run(db, "DELETE FROM login_failures WHERE throttle_key = ?", [key]);

  const token = await ctx.startSession(db, user.id);
  const now = isoNow();
  await run(db, "INSERT INTO login_events (user_id, ip, occurred_at) VALUES (?, ?, ?)", [user.id, ctx.ip, now]);
  await run(db, "UPDATE users SET last_login_at = ? WHERE id = ?", [now, user.id]);
  const fresh = await first(db, "SELECT * FROM users WHERE id = ?", [user.id]);
  return ctx.json(
    200,
    {
      ok: true,
      user: userJson(fresh),
      redirect: fresh.role === "admin" ? "/admin" : "/",
    },
    { cookie: ctx.sessionCookie(token) },
  );
}

export async function register(ctx) {
  const data = await ctx.readJson();
  const name = cleanText(data.name, "Full name", 80, true);
  const email = cleanEmail(data.email);
  const phone = cleanText(data.phone, "Phone", 40);
  const language = cleanLanguage(data.language);
  const password = data.password;
  if (typeof password !== "string" || !password) throw new ApiError(400, "Enter a password.");
  const problem = validatePassword(password);
  if (problem) throw new ApiError(400, problem);
  const username = email.split("@")[0].slice(0, 60);
  const db = ctx.db;
  const existing = await first(db, "SELECT id FROM users WHERE email = ?", [email]);
  if (existing) throw new ApiError(409, "An account already exists for that email. Sign in instead.");
  const passwordHash = await hashPassword(password, ctx.env);
  const now = isoNow();
  let userId;
  try {
    userId = await insertId(
      db,
      "INSERT INTO users (name, email, phone, role, status, password_hash, must_change_password, language, created_at) " +
        "VALUES (?, ?, ?, 'customer', 'active', ?, 0, ?, ?)",
      [name, email, phone, passwordHash, language, now],
    );
  } catch (err) {
    if (String(err && err.message).includes("UNIQUE")) {
      throw new ApiError(409, "An account already exists for that email. Sign in instead.");
    }
    throw err;
  }
  for (const [category, limit] of Object.entries(DEFAULT_BUDGETS)) {
    await run(db, "INSERT INTO budgets (user_id, category, limit_cents) VALUES (?, ?, ?)", [userId, category, limit]);
  }
  await notify(
    db, userId, "Welcome to Futurebank",
    "Your online banking profile is ready. Your accounts will appear here once they are opened.",
    "account",
  );
  await audit(db, userId, "registered", "user", userId, `${name} · ${email}`);
  const token = await ctx.startSession(db, userId);
  const user = await first(db, "SELECT * FROM users WHERE id = ?", [userId]);
  return ctx.json(
    201,
    { ok: true, username, user: userJson(user), redirect: "/" },
    { cookie: ctx.sessionCookie(token) },
  );
}

export async function setupAdmin(ctx) {
  if (await ctx.adminExists()) {
    throw new ApiError(409, "An administrator account already exists. Sign in instead.");
  }
  const data = await ctx.readJson();
  const name = cleanText(data.name, "Full name", 80, true);
  const email = cleanEmail(data.email);
  const phone = cleanText(data.phone, "Phone", 40);
  const password = data.password;
  if (typeof password !== "string" || !password) throw new ApiError(400, "Enter a password.");
  const problem = validatePassword(password);
  if (problem) throw new ApiError(400, problem);
  const db = ctx.db;
  const existing = await first(db, "SELECT id FROM users WHERE role = 'admin' LIMIT 1");
  if (existing) throw new ApiError(409, "An administrator account already exists. Sign in instead.");
  const passwordHash = await hashPassword(password, ctx.env);
  const now = isoNow();
  let userId;
  try {
    userId = await insertId(
      db,
      "INSERT INTO users (name, email, phone, role, status, password_hash, must_change_password, created_at) " +
        "VALUES (?, ?, ?, 'admin', 'active', ?, 0, ?)",
      [name, email, phone, passwordHash, now],
    );
  } catch (err) {
    if (String(err && err.message).includes("UNIQUE")) {
      throw new ApiError(409, "An administrator account already exists. Sign in instead.");
    }
    throw err;
  }
  await audit(db, userId, "created administrator", "user", userId, `${name} · ${email}`);
  const token = await ctx.startSession(db, userId);
  const user = await first(db, "SELECT * FROM users WHERE id = ?", [userId]);
  return ctx.json(
    201,
    { ok: true, user: userJson(user), redirect: "/admin" },
    { cookie: ctx.sessionCookie(token) },
  );
}

export async function logout(ctx) {
  const token = ctx.cookie(SESSION_COOKIE);
  if (token) {
    const digest = await tokenDigest(token);
    await run(ctx.db, "DELETE FROM sessions WHERE token_hash = ?", [digest]);
  }
  return ctx.json(200, { ok: true }, { cookie: ctx.clearCookie() });
}

export async function me(ctx) {
  const user = await ctx.requireUser();
  return ctx.json(200, { user: userJson(user) });
}

export async function changePassword(ctx) {
  const user = await ctx.requireUser();
  const data = await ctx.readJson();
  const current = data.currentPassword;
  const next = data.newPassword;
  if (typeof current !== "string" || !current) throw new ApiError(400, "Enter your current password.");
  if (typeof next !== "string") throw new ApiError(400, "Enter a new password.");
  const problem = validatePassword(next);
  if (problem) throw new ApiError(400, problem);
  if (current === next) throw new ApiError(400, "Choose a different password.");
  if (!(await verifyPassword(current, user.password_hash))) {
    throw new ApiError(400, "Your current password is not correct.");
  }
  const db = ctx.db;
  const newHash = await hashPassword(next, ctx.env);
  await run(db, "UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?", [newHash, user.id]);
  const token = ctx.cookie(SESSION_COOKIE);
  if (token) {
    const digest = await tokenDigest(token);
    await run(db, "DELETE FROM sessions WHERE user_id = ? AND token_hash != ?", [user.id, digest]);
  }
  await audit(db, user.id, "changed password", "user", user.id, "");
  return ctx.json(200, { ok: true });
}
