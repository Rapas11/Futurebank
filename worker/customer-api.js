import {
  ApiError,
  AVATAR_MAX_BYTES,
  OFFERS,
  SESSION_COOKIE,
  addDaysIso,
  all,
  amount2,
  audit,
  availableCents,
  blobBytes,
  budgetJson,
  cardRequestJson,
  cleanEmail,
  cleanInt,
  cleanIso,
  cleanLast4,
  cleanLanguage,
  cleanText,
  createMoneyRequest,
  createPendingTransaction,
  decodeAvatar,
  depositJson,
  externalJson,
  first,
  hashPassword,
  insertId,
  iso,
  isoNow,
  monthStartIso,
  newReference,
  notificationJson,
  notify,
  payeeJson,
  prep,
  redemptionJson,
  run,
  scheduledJson,
  sessionJson,
  supportApplyRead,
  supportJson,
  supportUnread,
  tokenDigest,
  txnJson,
  typingMapFor,
  userJson,
  verifyPassword,
  wireJson,
  beneficiaryJson,
  loanJson,
  accountJson,
  runDuePayments,
  markTyping,
} from "./shared.js";
import { checkPin } from "./guards.js";
import {
  investmentJson,
  investmentPlanJson,
  investmentWalletSummary,
  walletTransferJson,
} from "./investments-api.js";

function badPinInput(data) {
  const raw = data.pin === null || data.pin === undefined || data.pin === "" ? "" : String(data.pin);
  return raw.trim();
}

export async function customerOverview(ctx) {
  let user = await ctx.requireUser("customer");
  const db = ctx.db;
  const processedDue = await runDuePayments(db, user.id);
  if (processedDue.length) user = await first(db, "SELECT * FROM users WHERE id = ?", [user.id]);

  const accounts = await all(db, "SELECT * FROM accounts WHERE user_id = ? AND status != 'closed' ORDER BY id", [user.id]);
  const wires = await all(
    db,
    "SELECT w.*, a.name AS account_name, a.last4 AS sender_last4 FROM wire_requests w " +
      "JOIN accounts a ON a.id = w.account_id WHERE w.user_id = ? ORDER BY w.created_at DESC, w.id DESC LIMIT 20",
    [user.id],
  );
  const beneficiaries = await all(db, "SELECT * FROM wire_beneficiaries WHERE user_id = ? ORDER BY name, id", [user.id]);
  const cardRequest = await first(db, "SELECT * FROM card_requests WHERE user_id = ? ORDER BY id DESC LIMIT 1", [user.id]);
  const loans = await all(
    db,
    "SELECT l.*, a.name AS account_name, a.last4 AS account_last4 FROM loans l " +
      "JOIN accounts a ON a.id = l.account_id WHERE l.user_id = ? ORDER BY l.created_at DESC, l.id DESC",
    [user.id],
  );
  const txns = await all(
    db,
    "SELECT t.*, a.name AS account_name, a.last4 AS account_last4 FROM transactions t " +
      "JOIN accounts a ON a.id = t.account_id WHERE a.user_id = ? AND a.status != 'closed' " +
      "ORDER BY t.occurred_at DESC, t.id DESC",
    [user.id],
  );
  const payees = await all(db, "SELECT * FROM payees WHERE user_id = ? ORDER BY name", [user.id]);
  const scheduled = await all(db, "SELECT * FROM scheduled_payments WHERE user_id = ? ORDER BY next_date", [user.id]);
  const notifications = await all(
    db,
    "SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 50",
    [user.id],
  );
  const support = await all(
    db,
    "SELECT * FROM support_messages WHERE user_id = ? ORDER BY created_at DESC, id DESC",
    [user.id],
  );
  const supportReplies = await all(
    db,
    "SELECT r.* FROM support_replies r JOIN support_messages s ON s.id = r.ticket_id WHERE s.user_id = ? ORDER BY r.id",
    [user.id],
  );
  const repliesByTicket = new Map();
  for (const reply of supportReplies) {
    if (!repliesByTicket.has(reply.ticket_id)) repliesByTicket.set(reply.ticket_id, []);
    repliesByTicket.get(reply.ticket_id).push(reply);
  }
  const deposits = await all(
    db,
    "SELECT d.*, a.name AS account_name, a.last4 AS account_last4 FROM deposits d " +
      "JOIN accounts a ON a.id = d.account_id WHERE d.user_id = ? ORDER BY d.created_at DESC, d.id DESC",
    [user.id],
  );
  const external = await all(db, "SELECT * FROM external_accounts WHERE user_id = ? ORDER BY id", [user.id]);
  const budgets = await all(db, "SELECT * FROM budgets WHERE user_id = ? ORDER BY category", [user.id]);
  const redemptions = await all(
    db,
    "SELECT * FROM redemptions WHERE user_id = ? ORDER BY created_at DESC, id DESC",
    [user.id],
  );
  const recipients = await all(
    db,
    "SELECT * FROM recent_recipients WHERE user_id = ? ORDER BY last_sent_at DESC LIMIT 8",
    [user.id],
  );
  const activations = new Set(
    (await all(db, "SELECT offer_key FROM offer_activations WHERE user_id = ?", [user.id])).map((r) => r.offer_key),
  );
  const loginEvents = await all(
    db,
    "SELECT * FROM login_events WHERE user_id = ? ORDER BY occurred_at DESC, id DESC LIMIT 20",
    [user.id],
  );
  const currentToken = ctx.cookie(SESSION_COOKIE);
  let currentHash = null;
  if (currentToken) {
    currentHash = await tokenDigest(currentToken);
  }
  const sessions = await all(
    db,
    "SELECT * FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC",
    [user.id, isoNow()],
  );
  const start = monthStartIso();
  const spendRows = await all(
    db,
    "SELECT t.category, SUM(-t.amount_cents) AS spent FROM transactions t " +
      "JOIN accounts a ON a.id = t.account_id WHERE a.user_id = ? AND a.status != 'closed' " +
      "AND t.amount_cents < 0 AND t.status = 'completed' AND t.occurred_at >= ? " +
      "GROUP BY t.category ORDER BY spent DESC",
    [user.id, start],
  );

  const accountIds = new Set(accounts.map((row) => row.id));
  const total = accounts.reduce((sum, row) => sum + Number(row.balance_cents), 0);
  const spendable = accounts
    .filter((row) => row.type !== "card" && row.status === "active")
    .reduce((sum, row) => sum + Number(row.balance_cents), 0);
  const heldByAccount = new Map();
  for (const txn of txns) {
    if (txn.status === "pending" && txn.amount_cents < 0) {
      heldByAccount.set(txn.account_id, (heldByAccount.get(txn.account_id) || 0) - txn.amount_cents);
    }
  }
  const accountPayloads = accounts.map((row) => {
    const payload = accountJson(row);
    const held = Math.max(0, heldByAccount.get(row.id) || 0);
    payload.heldCents = held;
    payload.availableCents = row.balance_cents - held;
    return payload;
  });
  const holdsRow = await first(
    db,
    "SELECT COALESCE(SUM(-t.amount_cents), 0) AS held FROM transactions t " +
      "JOIN accounts a ON a.id = t.account_id WHERE a.user_id = ? AND t.status = 'pending' " +
      "AND t.amount_cents < 0 AND a.status != 'closed'",
    [user.id],
  );
  const holds = Math.max(0, Number((holdsRow && holdsRow.held) || 0));

  const offers = OFFERS.map((offer) => ({ ...offer, activated: activations.has(offer.key) }));

  const investmentPlans = await all(
    db,
    "SELECT * FROM investment_plans WHERE enabled = 1 ORDER BY sort_order, id",
  );
  const investmentWallet = await investmentWalletSummary(db, user.id);
  const investments = await all(
    db,
    "SELECT * FROM investments WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 100",
    [user.id],
  );
  const investmentTransfers = await all(
    db,
    "SELECT t.*, a.name AS account_name, a.last4 AS account_last4, tx.reference AS transfer_reference " +
      "FROM investment_transfers t LEFT JOIN accounts a ON a.id = t.account_id " +
      "LEFT JOIN transactions tx ON tx.id = t.transaction_id " +
      "WHERE t.user_id = ? ORDER BY t.created_at DESC, t.id DESC LIMIT 50",
    [user.id],
  );

  const typingMap = await typingMapFor(db);
  const supportPayloads = [];
  let supportUnreadTotal = 0;
  for (const row of support) {
    const payload = supportJson(row, repliesByTicket.get(row.id) || [], typingMap);
    payload.unread = supportUnread(row, payload, "customer");
    supportUnreadTotal += payload.unread;
    supportPayloads.push(payload);
  }
  const supportOnline = await ctx.supportAgentOnline();

  return ctx.json(200, {
    user: userJson(user),
    accounts: accountPayloads,
    transactions: txns.map(txnJson),
    totals: {
      totalCents: total,
      availableCents: Math.max(0, spendable - holds),
      holdCents: holds,
      accountCount: accountIds.size,
    },
    payees: payees.map(payeeJson),
    scheduled: scheduled.map(scheduledJson),
    wires: wires.map((row) => wireJson(row)),
    beneficiaries: beneficiaries.map(beneficiaryJson),
    cardRequest: cardRequest ? cardRequestJson(cardRequest) : null,
    loans: loans.map(loanJson),
    notifications: notifications.map(notificationJson),
    support: supportPayloads,
    supportOnline,
    supportUnread: supportUnreadTotal,
    deposits: deposits.map(depositJson),
    externalAccounts: external.map(externalJson),
    budgets: budgets.map(budgetJson),
    redemptions: redemptions.map(redemptionJson),
    recentRecipients: recipients.map((row) => ({
      id: row.id,
      name: row.name,
      email: row.email,
      lastSentAt: row.last_sent_at,
    })),
    offers,
    investments: {
      wallet: investmentWallet,
      plans: investmentPlans.map(investmentPlanJson),
      investments: investments.map(investmentJson),
      transfers: investmentTransfers.map(walletTransferJson),
    },
    loginEvents: loginEvents.map((row) => ({ id: row.id, ip: row.ip, occurredAt: row.occurred_at })),
    sessions: sessions.map((row) => sessionJson(row, currentHash)),
    spending: {
      monthStart: start,
      totalCents: spendRows.reduce((sum, row) => sum + Number(row.spent || 0), 0),
      categories: spendRows.map((row) => ({ category: row.category, spentCents: row.spent })),
    },
  });
}

export async function customerPinStatus(ctx) {
  const user = await ctx.requireUser("customer");
  return ctx.json(200, { set: Boolean(user.pin_hash), lockedUntil: user.pin_locked_until });
}

export async function customerPinSet(ctx) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const pin = data.pin === null || data.pin === undefined || data.pin === "" ? "" : String(data.pin).trim();
  if (!/^\d{4}$/.test(pin)) throw new ApiError(400, "Choose a 4-digit transaction PIN.");
  if (["0000", "1111", "1234", "4321"].includes(pin)) {
    throw new ApiError(400, "Choose a PIN that is harder to guess.");
  }
  const password = data.password === null || data.password === undefined ? "" : String(data.password);
  if (!(await verifyPassword(password, user.password_hash))) {
    throw new ApiError(403, "Enter your sign-in password to set the PIN.");
  }
  const hash = await hashPassword(pin, ctx.env);
  const db = ctx.db;
  await run(
    db,
    "UPDATE users SET pin_hash = ?, pin_failed = 0, pin_locked_until = NULL WHERE id = ?",
    [hash, user.id],
  );
  await audit(db, user.id, "set transaction PIN", "user", user.id, "");
  return ctx.json(200, { ok: true, set: true });
}

export async function customerTransfer(ctx) {
  const user = await ctx.requireUser("customer");
  if (user.must_change_password) throw new ApiError(403, "Change your temporary password before moving money.");
  const data = await ctx.readJson();
  const fromId = cleanInt(data.fromId, "Source account", 1);
  const toId = cleanInt(data.toId, "Destination account", 1);
  const amount = cleanInt(data.amountCents, "Amount", 1, 100_000_000);
  if (fromId === toId) throw new ApiError(400, "Choose two different accounts.");
  const db = ctx.db;
  const rows = await all(db, "SELECT * FROM accounts WHERE id IN (?, ?) AND user_id = ?", [fromId, toId, user.id]);
  const accounts = new Map(rows.map((row) => [row.id, row]));
  const source = accounts.get(fromId);
  const target = accounts.get(toId);
  if (!source || !target) throw new ApiError(404, "Account not found.");
  for (const account of [source, target]) {
    if (account.status === "frozen") throw new ApiError(400, `${account.name} is frozen.`);
    if (account.status === "closed") throw new ApiError(400, `${account.name} is closed.`);
    if (account.type === "card") throw new ApiError(400, "Transfers are only available between cash accounts.");
  }
  await checkPin(ctx, user, data);
  if ((await availableCents(db, source.id)) < amount) {
    throw new ApiError(400, "That is more than the available balance.");
  }
  const now = isoNow();
  const description = `Transfer to ${target.name}`;
  const txn = await createPendingTransaction(db, source.id, description, "Transfer", -amount, "", user.id, now);
  await createMoneyRequest(db, {
    user_id: user.id,
    kind: "transfer",
    account_id: source.id,
    to_account_id: target.id,
    amount_cents: amount,
    description,
    category: "Transfer",
    counterparty: target.name,
    transaction_id: txn.id,
    reference: txn.reference,
    created_at: now,
  });
  return ctx.json(200, { ok: true });
}

export async function customerPayment(ctx) {
  const user = await ctx.requireUser("customer");
  if (user.must_change_password) throw new ApiError(403, "Change your temporary password before moving money.");
  const data = await ctx.readJson();
  const accountId = cleanInt(data.accountId, "Account", 1);
  const amount = cleanInt(data.amountCents, "Amount", 1, 100_000_000);
  const kind = data.kind;
  if (kind !== "send" && kind !== "pay") throw new ApiError(400, "Choose a payment type.");
  const counterparty = cleanText(data.counterparty, "Recipient", 80, true);
  const note = cleanText(data.note, "Note", 120);
  const db = ctx.db;
  const account = await first(db, "SELECT * FROM accounts WHERE id = ? AND user_id = ?", [accountId, user.id]);
  if (!account) throw new ApiError(404, "Account not found.");
  if (account.status !== "active") throw new ApiError(400, `${account.name} is ${account.status}.`);
  if (account.type === "card") throw new ApiError(400, "Choose a checking or savings account.");
  await checkPin(ctx, user, data);
  if ((await availableCents(db, account.id)) < amount) {
    throw new ApiError(400, "That is more than the available balance.");
  }
  const now = isoNow();
  let description = `${kind === "send" ? "Sent to" : "Payment to"} ${counterparty}`;
  if (note) description = `${description} — ${note}`;
  const category = kind === "send" ? "Transfers" : "Bills";
  const txn = await createPendingTransaction(db, account.id, description, category, -amount, counterparty, user.id, now);
  await createMoneyRequest(db, {
    user_id: user.id,
    kind: "payment",
    account_id: account.id,
    amount_cents: amount,
    description,
    category,
    counterparty,
    note,
    transaction_id: txn.id,
    reference: txn.reference,
    created_at: now,
  });
  return ctx.json(200, { ok: true });
}

export async function customerProfile(ctx) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const name = cleanText("name" in data ? data.name : user.name, "Name", 80, true);
  const phone = cleanText("phone" in data ? data.phone : user.phone, "Phone", 40);
  const address = cleanText("addressLine" in data ? data.addressLine : user.address_line, "Street address", 120);
  const city = cleanText("city" in data ? data.city : user.city, "City", 60);
  const state = cleanText("state" in data ? data.state : user.state, "State", 40);
  const zipCode = cleanText("zip" in data ? data.zip : user.zip, "ZIP code", 12);
  const db = ctx.db;
  await run(
    db,
    "UPDATE users SET name = ?, phone = ?, address_line = ?, city = ?, state = ?, zip = ? WHERE id = ?",
    [name, phone, address, city, state, zipCode, user.id],
  );
  await audit(db, user.id, "updated profile", "user", user.id, name);
  const updated = await first(db, "SELECT * FROM users WHERE id = ?", [user.id]);
  return ctx.json(200, { user: userJson(updated) });
}

export async function customerAvatarGet(ctx) {
  const user = await ctx.requireUser("customer");
  const row = await first(ctx.db, "SELECT avatar, avatar_mime FROM users WHERE id = ?", [user.id]);
  const bytes = row ? blobBytes(row.avatar) : null;
  if (!row || !bytes) throw new ApiError(404, "No profile photo.");
  return ctx.image(bytes, row.avatar_mime || "image/jpeg");
}

export async function customerAvatarSet(ctx) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const { mime, raw } = decodeAvatar(data.dataUrl);
  const db = ctx.db;
  await run(
    db,
    "UPDATE users SET avatar = ?, avatar_mime = ?, avatar_updated_at = ? WHERE id = ?",
    [raw, mime, isoNow(), user.id],
  );
  await audit(db, user.id, "updated profile photo", "user", user.id);
  const updated = await first(db, "SELECT * FROM users WHERE id = ?", [user.id]);
  return ctx.json(200, { user: userJson(updated) });
}

export async function customerAvatarDelete(ctx) {
  const user = await ctx.requireUser("customer");
  const db = ctx.db;
  await run(
    db,
    "UPDATE users SET avatar = NULL, avatar_mime = '', avatar_updated_at = NULL WHERE id = ?",
    [user.id],
  );
  await audit(db, user.id, "removed profile photo", "user", user.id);
  const updated = await first(db, "SELECT * FROM users WHERE id = ?", [user.id]);
  return ctx.json(200, { user: userJson(updated) });
}

export async function customerPreferences(ctx) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const hide = data.hideBalances;
  const alerts = data.activityAlerts;
  const goalInput = "savingsGoalCents" in data ? data.savingsGoalCents : user.savings_goal_cents;
  if (hide !== null && hide !== undefined && typeof hide !== "boolean") {
    throw new ApiError(400, "hideBalances must be true or false.");
  }
  if (alerts !== null && alerts !== undefined && typeof alerts !== "boolean") {
    throw new ApiError(400, "activityAlerts must be true or false.");
  }
  const goal = cleanInt(goalInput, "Savings goal", 0, 100_000_000);
  const language = cleanLanguage("language" in data ? data.language : undefined, user.language);
  const db = ctx.db;
  await run(
    db,
    "UPDATE users SET hide_balances = ?, activity_alerts = ?, savings_goal_cents = ?, language = ? WHERE id = ?",
    [
      hide !== null && hide !== undefined ? Number(hide) : Number(Boolean(user.hide_balances)),
      alerts !== null && alerts !== undefined ? Number(alerts) : Number(Boolean(user.activity_alerts)),
      goal,
      language,
      user.id,
    ],
  );
  const updated = await first(db, "SELECT * FROM users WHERE id = ?", [user.id]);
  return ctx.json(200, { user: userJson(updated) });
}

export async function customerSend(ctx) {
  const user = await ctx.requireUser("customer");
  if (user.must_change_password) throw new ApiError(403, "Change your temporary password before moving money.");
  const data = await ctx.readJson();
  const accountId = cleanInt(data.accountId, "Account", 1);
  const amount = cleanInt(data.amountCents, "Amount", 1, 100_000_000);
  const email = cleanEmail(data.email, true);
  const note = cleanText(data.note, "Note", 120);
  if (email === user.email.toLowerCase()) throw new ApiError(400, "Choose another Futurebank customer.");
  const db = ctx.db;
  const recipient = await first(db, "SELECT * FROM users WHERE email = ? AND role = 'customer'", [email]);
  if (!recipient) throw new ApiError(404, "No Futurebank customer uses that email address.");
  if (recipient.status !== "active") throw new ApiError(400, "That customer cannot receive money right now.");
  const source = await first(db, "SELECT * FROM accounts WHERE id = ? AND user_id = ?", [accountId, user.id]);
  if (!source) throw new ApiError(404, "Account not found.");
  if (source.status !== "active" || source.type === "card") {
    throw new ApiError(400, "Choose an active checking or savings account.");
  }
  await checkPin(ctx, user, data);
  if ((await availableCents(db, source.id)) < amount) {
    throw new ApiError(400, "That is more than the available balance.");
  }
  const target = await first(
    db,
    "SELECT * FROM accounts WHERE user_id = ? AND status = 'active' AND type != 'card' ORDER BY id LIMIT 1",
    [recipient.id],
  );
  if (!target) throw new ApiError(400, "That customer has no account that can receive money.");
  const now = isoNow();
  const description = `Sent to ${recipient.name}` + (note ? ` — ${note}` : "");
  const txn = await createPendingTransaction(db, source.id, description, "Transfers", -amount, recipient.name, user.id, now);
  await createMoneyRequest(db, {
    user_id: user.id,
    kind: "send",
    account_id: source.id,
    to_account_id: target.id,
    recipient_user_id: recipient.id,
    amount_cents: amount,
    description,
    category: "Transfers",
    counterparty: recipient.name,
    note,
    transaction_id: txn.id,
    reference: txn.reference,
    created_at: now,
  });
  await run(db, "DELETE FROM recent_recipients WHERE user_id = ? AND email = ?", [user.id, recipient.email]);
  await run(db, "INSERT INTO recent_recipients (user_id, name, email, last_sent_at) VALUES (?, ?, ?, ?)", [
    user.id, recipient.name, recipient.email, now,
  ]);
  await audit(
    db, user.id, "submitted money transfer", "user", recipient.id,
    `${user.email} → ${recipient.email} · ${amount} cents`,
  );
  return ctx.json(200, { ok: true });
}

export async function customerPayees(ctx) {
  const user = await ctx.requireUser("customer");
  const rows = await all(ctx.db, "SELECT * FROM payees WHERE user_id = ? ORDER BY name", [user.id]);
  return ctx.json(200, { payees: rows.map(payeeJson) });
}

export async function customerPayeeCreate(ctx) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const name = cleanText(data.name, "Payee name", 80, true);
  const category = cleanText(data.category || "Bills", "Category", 40);
  const ref = cleanText(data.accountRef, "Account reference", 40);
  const autopay = Boolean(data.autopay);
  const db = ctx.db;
  const payeeId = await insertId(
    db,
    "INSERT INTO payees (user_id, name, category, account_ref, autopay, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [user.id, name, category, ref, Number(autopay), isoNow()],
  );
  const row = await first(db, "SELECT * FROM payees WHERE id = ?", [payeeId]);
  return ctx.json(201, { payee: payeeJson(row) });
}

export async function customerPayeeUpdate(ctx, payeeId) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM payees WHERE id = ? AND user_id = ?", [payeeId, user.id]);
  if (!row) throw new ApiError(404, "Payee not found.");
  const name = cleanText("name" in data ? data.name : row.name, "Payee name", 80, true);
  const category = cleanText("category" in data ? data.category : row.category, "Category", 40);
  const ref = cleanText("accountRef" in data ? data.accountRef : row.account_ref, "Account reference", 40);
  const autopay = "autopay" in data ? Boolean(data.autopay) : Boolean(row.autopay);
  await run(db, "UPDATE payees SET name = ?, category = ?, account_ref = ?, autopay = ? WHERE id = ?", [
    name, category, ref, Number(autopay), payeeId,
  ]);
  await run(db, "UPDATE scheduled_payments SET payee_name = ? WHERE payee_id = ? AND user_id = ?", [
    name, payeeId, user.id,
  ]);
  const updated = await first(db, "SELECT * FROM payees WHERE id = ?", [payeeId]);
  return ctx.json(200, { payee: payeeJson(updated) });
}

export async function customerPayeeDelete(ctx, payeeId) {
  const user = await ctx.requireUser("customer");
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM payees WHERE id = ? AND user_id = ?", [payeeId, user.id]);
  if (!row) throw new ApiError(404, "Payee not found.");
  await db.batch([
    prep(db, "DELETE FROM scheduled_payments WHERE payee_id = ? AND user_id = ?", [payeeId, user.id]),
    prep(db, "DELETE FROM payees WHERE id = ?", [payeeId]),
  ]);
  return ctx.json(200, { ok: true });
}

export async function customerScheduledCreate(ctx) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const accountId = cleanInt(data.accountId, "Account", 1);
  const amount = cleanInt(data.amountCents, "Amount", 1, 100_000_000);
  const cadence = data.cadence || "once";
  if (cadence !== "once" && cadence !== "monthly") throw new ApiError(400, "Choose one time or monthly.");
  const nextDate = cleanIso(data.nextDate);
  let payeeId = data.payeeId;
  const db = ctx.db;
  const account = await first(db, "SELECT * FROM accounts WHERE id = ? AND user_id = ?", [accountId, user.id]);
  if (!account) throw new ApiError(404, "Account not found.");
  if (account.status !== "active" || account.type === "card") {
    throw new ApiError(400, "Choose an active checking or savings account.");
  }
  await checkPin(ctx, user, data);
  let payeeName = cleanText(data.payeeName, "Payee", 80);
  if (payeeId !== null && payeeId !== undefined && payeeId !== "") {
    payeeId = cleanInt(payeeId, "Payee", 1);
    const payee = await first(db, "SELECT * FROM payees WHERE id = ? AND user_id = ?", [payeeId, user.id]);
    if (!payee) throw new ApiError(404, "Payee not found.");
    payeeName = payee.name;
  } else {
    payeeId = null;
  }
  if (!payeeName) throw new ApiError(400, "Choose or enter a payee.");
  const scheduledId = await insertId(
    db,
    "INSERT INTO scheduled_payments (user_id, account_id, payee_id, payee_name, amount_cents, next_date, cadence, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [user.id, accountId, payeeId, payeeName, amount, nextDate, cadence, isoNow()],
  );
  const row = await first(db, "SELECT * FROM scheduled_payments WHERE id = ?", [scheduledId]);
  return ctx.json(201, { scheduled: scheduledJson(row) });
}

export async function customerScheduledDelete(ctx, scheduledId) {
  const user = await ctx.requireUser("customer");
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM scheduled_payments WHERE id = ? AND user_id = ?", [scheduledId, user.id]);
  if (!row) throw new ApiError(404, "Scheduled payment not found.");
  await run(db, "DELETE FROM scheduled_payments WHERE id = ?", [scheduledId]);
  return ctx.json(200, { ok: true });
}

export async function customerNotificationsRead(ctx) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  let notificationId = data.id;
  const db = ctx.db;
  if (notificationId === null || notificationId === undefined || notificationId === "") {
    await run(db, "UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL", [isoNow(), user.id]);
  } else {
    notificationId = cleanInt(notificationId, "Notification", 1);
    await run(db, "UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ?", [isoNow(), notificationId, user.id]);
  }
  return ctx.json(200, { ok: true });
}

export async function customerDepositCreate(ctx) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const accountId = cleanInt(data.accountId, "Account", 1);
  const amount = cleanInt(data.amountCents, "Amount", 100, 10_000_000);
  const checkNumber = cleanText(data.checkNumber, "Check number", 20);
  const db = ctx.db;
  const account = await first(db, "SELECT * FROM accounts WHERE id = ? AND user_id = ?", [accountId, user.id]);
  if (!account) throw new ApiError(404, "Account not found.");
  if (account.status !== "active" || account.type === "card") {
    throw new ApiError(400, "Choose an active checking or savings account.");
  }
  await checkPin(ctx, user, data);
  const now = isoNow();
  const depositId = await insertId(
    db,
    "INSERT INTO deposits (user_id, account_id, amount_cents, check_number, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)",
    [user.id, accountId, amount, checkNumber, now],
  );
  await notify(
    db, user.id, "Deposit submitted",
    `Your ${amount2(amount)} deposit to ${account.name} is pending.`,
    "deposit",
  );
  const row = await first(
    db,
    "SELECT d.*, a.name AS account_name, a.last4 AS account_last4 FROM deposits d JOIN accounts a ON a.id = d.account_id WHERE d.id = ?",
    [depositId],
  );
  return ctx.json(201, { deposit: depositJson(row) });
}

export async function customerExternalCreate(ctx) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const bankName = cleanText(data.bankName, "Bank name", 80, true);
  const last4 = cleanLast4(data.accountLast4);
  const nickname = cleanText(data.nickname, "Nickname", 60);
  const db = ctx.db;
  const externalId = await insertId(
    db,
    "INSERT INTO external_accounts (user_id, bank_name, account_last4, nickname, created_at) VALUES (?, ?, ?, ?, ?)",
    [user.id, bankName, last4, nickname, isoNow()],
  );
  const row = await first(db, "SELECT * FROM external_accounts WHERE id = ?", [externalId]);
  return ctx.json(201, { externalAccount: externalJson(row) });
}

export async function customerExternalDelete(ctx, externalId) {
  const user = await ctx.requireUser("customer");
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM external_accounts WHERE id = ? AND user_id = ?", [externalId, user.id]);
  if (!row) throw new ApiError(404, "Linked account not found.");
  await run(db, "DELETE FROM external_accounts WHERE id = ?", [externalId]);
  return ctx.json(200, { ok: true });
}

export async function customerExternalTransfer(ctx) {
  const user = await ctx.requireUser("customer");
  if (user.must_change_password) throw new ApiError(403, "Change your temporary password before moving money.");
  const data = await ctx.readJson();
  const externalId = cleanInt(data.externalId, "Linked account", 1);
  const accountId = cleanInt(data.accountId, "Account", 1);
  const amount = cleanInt(data.amountCents, "Amount", 100, 10_000_000);
  const db = ctx.db;
  const external = await first(db, "SELECT * FROM external_accounts WHERE id = ? AND user_id = ?", [externalId, user.id]);
  if (!external) throw new ApiError(404, "Linked account not found.");
  const source = await first(db, "SELECT * FROM accounts WHERE id = ? AND user_id = ?", [accountId, user.id]);
  if (!source) throw new ApiError(404, "Account not found.");
  if (source.status !== "active" || source.type === "card") {
    throw new ApiError(400, "Choose an active checking or savings account.");
  }
  await checkPin(ctx, user, data);
  if ((await availableCents(db, source.id)) < amount) {
    throw new ApiError(400, "That is more than the available balance.");
  }
  const now = isoNow();
  const description = `Transfer to ${external.bank_name} ••${external.account_last4}`;
  const counterparty = `${external.bank_name} ••${external.account_last4}`;
  const txn = await createPendingTransaction(db, source.id, description, "Transfers", -amount, counterparty, user.id, now);
  await createMoneyRequest(db, {
    user_id: user.id,
    kind: "external",
    account_id: source.id,
    external_account_id: external.id,
    amount_cents: amount,
    description,
    category: "Transfers",
    counterparty,
    transaction_id: txn.id,
    reference: txn.reference,
    created_at: now,
  });
  return ctx.json(200, { ok: true });
}

export async function customerBudgetSave(ctx) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const category = cleanText(data.category, "Category", 40, true);
  const limit = cleanInt(data.limitCents, "Monthly limit", 0, 100_000_000);
  const db = ctx.db;
  if (limit === 0) {
    await run(db, "DELETE FROM budgets WHERE user_id = ? AND category = ?", [user.id, category]);
  } else {
    await run(
      db,
      "INSERT INTO budgets (user_id, category, limit_cents) VALUES (?, ?, ?) " +
        "ON CONFLICT(user_id, category) DO UPDATE SET limit_cents = excluded.limit_cents",
      [user.id, category, limit],
    );
  }
  return ctx.json(200, { ok: true });
}

export async function customerBudgetDelete(ctx, category) {
  const user = await ctx.requireUser("customer");
  await run(ctx.db, "DELETE FROM budgets WHERE user_id = ? AND category = ?", [user.id, category]);
  return ctx.json(200, { ok: true });
}

export async function customerOfferToggle(ctx, offerKey) {
  const user = await ctx.requireUser("customer");
  if (!OFFERS.some((offer) => offer.key === offerKey)) throw new ApiError(404, "Offer not found.");
  const db = ctx.db;
  const existing = await first(db, "SELECT 1 AS found FROM offer_activations WHERE user_id = ? AND offer_key = ?", [
    user.id, offerKey,
  ]);
  let activated;
  if (existing) {
    await run(db, "DELETE FROM offer_activations WHERE user_id = ? AND offer_key = ?", [user.id, offerKey]);
    activated = false;
  } else {
    await run(db, "INSERT INTO offer_activations (user_id, offer_key, activated_at) VALUES (?, ?, ?)", [
      user.id, offerKey, isoNow(),
    ]);
    activated = true;
  }
  return ctx.json(200, { ok: true, activated });
}

export async function customerCardLock(ctx, accountId) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const locked = data.locked;
  if (typeof locked !== "boolean") throw new ApiError(400, "locked must be true or false.");
  const db = ctx.db;
  const account = await first(db, "SELECT * FROM accounts WHERE id = ? AND user_id = ?", [accountId, user.id]);
  if (!account) throw new ApiError(404, "Account not found.");
  if (account.type !== "card") throw new ApiError(400, "Only a card can be locked.");
  if (account.status === "closed") throw new ApiError(400, "This card is closed.");
  const status = locked ? "frozen" : "active";
  await run(db, "UPDATE accounts SET status = ?, updated_at = ? WHERE id = ?", [status, isoNow(), accountId]);
  await notify(
    db, user.id, locked ? "Card locked" : "Card unlocked",
    `${account.name} ••${account.last4} is now ${locked ? "locked" : "ready to use"}.`,
    "card",
  );
  return ctx.json(200, { ok: true, locked });
}

export async function customerStatementCsv(ctx) {
  const user = await ctx.requireUser("customer");
  const accountIdText = ctx.query.accountId || "";
  if (!/^\d+$/.test(accountIdText)) throw new ApiError(400, "Choose an account.");
  const db = ctx.db;
  const account = await first(db, "SELECT * FROM accounts WHERE id = ? AND user_id = ?", [
    parseInt(accountIdText, 10), user.id,
  ]);
  if (!account) throw new ApiError(404, "Account not found.");
  const params = [account.id];
  const clauses = ["account_id = ?"];
  if (ctx.query.from) {
    clauses.push("occurred_at >= ?");
    params.push(cleanIso(ctx.query.from, "Start date"));
  }
  if (ctx.query.to) {
    clauses.push("occurred_at <= ?");
    params.push(cleanIso(ctx.query.to, "End date"));
  }
  const rows = await all(
    db,
    `SELECT * FROM transactions WHERE ${clauses.join(" AND ")} ORDER BY occurred_at`,
    params,
  );
  const csvEscape = (value) => {
    const text = value === null || value === undefined ? "" : String(value);
    if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
    return text;
  };
  const lines = [["Date", "Description", "Category", "Amount (USD)", "Status", "Reference"]];
  for (const row of rows) {
    lines.push([
      String(row.occurred_at).slice(0, 10),
      row.description,
      row.category,
      (row.amount_cents / 100).toFixed(2),
      row.status,
      row.reference,
    ]);
  }
  const content = lines.map((line) => line.map(csvEscape).join(",")).join("\r\n") + "\r\n";
  const pretty = account.name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase() || "account";
  const filename = `futurebank-${pretty}-${isoNow().slice(0, 10)}.csv`;
  return ctx.download(filename, content);
}

export async function customerSessionRevoke(ctx) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const sessionId = cleanText(data.id, "Session", 64, true);
  if (sessionId.length < 8) throw new ApiError(400, "Session not found.");
  const token = ctx.cookie(SESSION_COOKIE);
  let currentHash = "";
  if (token) {
    currentHash = await tokenDigest(token);
  }
  const db = ctx.db;
  const matches = await all(db, "SELECT token_hash FROM sessions WHERE user_id = ? AND token_hash LIKE ?", [
    user.id, `${sessionId}%`,
  ]);
  if (!matches.length) throw new ApiError(404, "Session not found.");
  if (matches.some((row) => row.token_hash === currentHash)) {
    throw new ApiError(400, "That is your current session. Use Sign out to end it.");
  }
  await run(db, "DELETE FROM sessions WHERE user_id = ? AND token_hash LIKE ?", [user.id, `${sessionId}%`]);
  return ctx.json(200, { ok: true });
}

export async function customerRedeem(ctx) {
  const user = await ctx.requireUser("customer");
  const data = await ctx.readJson();
  const points = cleanInt(data.points, "Points", 500, 10_000_000);
  if (points > user.reward_points) throw new ApiError(400, "That is more than your points balance.");
  const accountId = cleanInt(data.accountId, "Account", 1);
  const amount = Math.floor((points * 100) / 80);
  const db = ctx.db;
  const account = await first(db, "SELECT * FROM accounts WHERE id = ? AND user_id = ?", [accountId, user.id]);
  if (!account) throw new ApiError(404, "Account not found.");
  if (account.status !== "active" || account.type === "card") {
    throw new ApiError(400, "Choose an active checking or savings account.");
  }
  await checkPin(ctx, user, data);
  const now = isoNow();
  await run(db, "UPDATE users SET reward_points = reward_points - ? WHERE id = ?", [points, user.id]);
  const txn = await createPendingTransaction(db, account.id, "Rewards cash back", "Rewards", amount, "", user.id, now);
  await createMoneyRequest(db, {
    user_id: user.id,
    kind: "rewards",
    account_id: account.id,
    amount_cents: amount,
    points,
    description: "Rewards cash back",
    category: "Rewards",
    counterparty: "Futurebank Rewards",
    transaction_id: txn.id,
    reference: txn.reference,
    created_at: now,
  });
  return ctx.json(200, { ok: true, amountCents: amount });
}
