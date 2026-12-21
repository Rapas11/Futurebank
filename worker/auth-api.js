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
  accountJson,
  createRecoveryCodes,
  openEverydayChecking,
  normalizeRecoveryCode,
  recoveryStatus,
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
  const checking = await openEverydayChecking(db, userId);
  await notify(
    db, userId, "Welcome to Futurebank",
    "Your profile is ready and your Everyday Checking account is open with a $0.00 balance. Set your PIN to start moving money.",
    "account",
  );
  await audit(db, userId, "registered", "user", userId, `${name} · ${email}`);
  const token = await ctx.startSession(db, userId);
  const user = await first(db, "SELECT * FROM users WHERE id = ?", [userId]);
  return ctx.json(
    201,
    { ok: true, username, user: userJson(user), account: accountJson(checking), redirect: "/" },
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
  const recoveryCodes = await createRecoveryCodes(db, userId);
  await audit(
    db, userId, "generated recovery codes", "user", userId,
    `${recoveryCodes.length} single-use codes`,
  );
  const token = await ctx.startSession(db, userId);
  const user = await first(db, "SELECT * FROM users WHERE id = ?", [userId]);
  return ctx.json(
    201,
    { ok: true, user: userJson(user), recoveryCodes, redirect: "/admin" },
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

export async function adminSecurity(ctx) {
  const admin = await ctx.requireUser("admin");
  const recovery = await recoveryStatus(ctx.db, admin.id);
  return ctx.json(200, { ok: true, recovery });
}

export async function adminRecoveryRegenerate(ctx) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const password = data.password;
  if (typeof password !== "string" || !password) throw new ApiError(400, "Enter your current password.");
  const db = ctx.db;
  const current = await first(db, "SELECT * FROM users WHERE id = ? AND role = 'admin'", [admin.id]);
  if (!current) throw new ApiError(401, "Sign in to continue.");
  if (!(await verifyPassword(password, current.password_hash))) {
    throw new ApiError(400, "Your password is not correct.");
  }
  const recoveryCodes = await createRecoveryCodes(db, admin.id);
  await audit(
    db, admin.id, "regenerated recovery codes", "user", admin.id,
    `${recoveryCodes.length} single-use codes`,
  );
  const recovery = await recoveryStatus(db, admin.id);
  return ctx.json(200, { ok: true, recoveryCodes, recovery });
}

export async function adminRecover(ctx) {
  const data = await ctx.readJson();
  const email = cleanEmail(data.email, true);
  const rawCode = data.code;
  const next = typeof data.newPassword === "string" ? data.newPassword : data.password;
  if (typeof next !== "string" || !next) throw new ApiError(400, "Enter a new password.");
  const problem = validatePassword(next);
  if (problem) throw new ApiError(400, problem);

  const db = ctx.db;
  const key = `recover:${ctx.ip}:${email}`;
  const cutoff = Date.now() - 600_000;
  await run(db, "DELETE FROM login_failures WHERE throttle_key = ? AND attempted_at <= ?", [key, cutoff]);
  const counted = await first(
    db,
    "SELECT COUNT(*) AS total FROM login_failures WHERE throttle_key = ? AND attempted_at > ?",
    [key, cutoff],
  );
  if (Number((counted && counted.total) || 0) >= 5) {
    throw new ApiError(429, "Too many recovery attempts. Try again in a few minutes.");
  }

  const invalid = async () => {
    await run(db, "INSERT INTO login_failures (throttle_key, attempted_at) VALUES (?, ?)", [key, Date.now()]);
    throw new ApiError(400, "That email or recovery code is not valid.");
  };

  const code = normalizeRecoveryCode(rawCode);
  if (!code) return await invalid();
  const admin = await first(db, "SELECT * FROM users WHERE email = ? AND role = 'admin'", [email]);
  if (!admin || admin.status !== "active") return await invalid();
  const digest = await tokenDigest(code);
  const row = await first(
    db,
    "SELECT * FROM admin_recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL",
    [admin.id, digest],
  );
  if (!row) return await invalid();

  const now = isoNow();
  const used = await run(
    db,
    "UPDATE admin_recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL",
    [now, row.id],
  );
  const changes = Number((used && used.meta && used.meta.changes) || 0);
  if (changes < 1) return await invalid();

  const passwordHash = await hashPassword(next, ctx.env);
  await run(db, "UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?", [passwordHash, admin.id]);
  await run(db, "DELETE FROM sessions WHERE user_id = ?", [admin.id]);
  await run(db, "DELETE FROM login_failures WHERE throttle_key = ?", [key]);
  await audit(db, admin.id, "used recovery code", "user", admin.id, "Password reset with a single-use recovery code");
  return ctx.json(200, { ok: true, redirect: "/admin/login" });
}
