import {
  ApiError,
  first,
  run,
  isoNow,
  supportTime,
  verifyPassword,
  hashPassword,
} from "./shared.js";

export function requireMethod(method, expected) {
  if (method !== expected) throw new ApiError(405, "Method not allowed.");
}

export async function checkPin(ctx, user, data) {
  const db = ctx.db;
  const current = await first(db, "SELECT * FROM users WHERE id = ?", [user.id]);
  if (!current) throw new ApiError(401, "Sign in to continue.");
  if (!current.pin_hash) throw new ApiError(403, "Set up your transaction PIN before moving money.");
  const rawPin = data.pin === null || data.pin === undefined || data.pin === "" ? "" : String(data.pin);
  const pin = rawPin.trim();
  if (!/^\d{4}$/.test(pin)) throw new ApiError(400, "Enter your 4-digit transaction PIN.");
  const locked = current.pin_locked_until;
  if (locked && supportTime(locked) !== null && supportTime(locked) > Date.now() * 1000) {
    throw new ApiError(423, "Too many incorrect PIN attempts. Try again in a few minutes.");
  }
  const ok = await verifyPassword(pin, current.pin_hash);
  if (!ok) {
    const failures = Number(current.pin_failed || 0) + 1;
    if (failures >= 5) {
      const until = isoNowPlusMinutes(15);
      await run(db, "UPDATE users SET pin_failed = 0, pin_locked_until = ? WHERE id = ?", [until, current.id]);
      throw new ApiError(423, "Too many incorrect PIN attempts. Try again in 15 minutes.");
    }
    await run(db, "UPDATE users SET pin_failed = ? WHERE id = ?", [failures, current.id]);
    throw new ApiError(401, "Incorrect PIN.");
  }
  await run(db, "UPDATE users SET pin_failed = 0, pin_locked_until = NULL WHERE id = ?", [current.id]);
}

function isoNowPlusMinutes(minutes) {
  const d = new Date(Date.now() + minutes * 60_000);
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}
