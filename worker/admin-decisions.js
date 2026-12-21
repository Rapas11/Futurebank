import {
  ApiError,
  CARD_BRAND_NAMES,
  allocateLast4,
  amount2,
  cardRequestJson,
  cleanInt,
  cleanText,
  depositJson,
  first,
  iso,
  isoNow,
  loanJson,
  newAccountNumber,
  newCardExpiry,
  newDecisionToken,
  newReference,
  prep,
  prepAudit,
  prepNotify,
  wireJson,
} from "./shared.js";

function changed(result) {
  const meta = result && result.meta;
  const changes = meta && meta.changes !== undefined ? meta.changes : result && result.changes;
  return Number(changes || 0);
}

function guarded(table, id, token) {
  return {
    sql: `EXISTS (SELECT 1 FROM ${table} WHERE id = ? AND decision_token = ?)`,
    params: [id, token],
  };
}

function guardInsertTransaction(db, table, id, token, opts) {
  // If a pending hold transaction exists, completing it is enough. If it is
  // missing, insert the completed ledger entry in the same guarded batch.
  const g = guarded(table, id, token);
  const updateExisting = prep(
    db,
    `UPDATE transactions SET status = 'completed' WHERE id = ? AND ${g.sql}`,
    [opts.transactionId ?? null, ...g.params],
  );
  const insertMissing = prep(
    db,
    "INSERT INTO transactions (account_id, description, category, amount_cents, status, " +
      "occurred_at, reference, counterparty, created_by, created_at) " +
      "SELECT ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ? " +
      `WHERE ${g.sql} AND NOT EXISTS (SELECT 1 FROM transactions WHERE id = ?)`,
    [
      opts.accountId,
      String(opts.description || "Transaction").slice(0, 100),
      opts.category || "General",
      opts.amountCents,
      opts.now,
      newReference(),
      opts.counterparty || "",
      opts.createdBy ?? null,
      opts.now,
      ...g.params,
      opts.transactionId ?? null,
    ],
  );
  return [updateExisting, insertMissing];
}

function guardInsertPlainTransaction(db, table, id, token, opts) {
  const g = guarded(table, id, token);
  return prep(
    db,
    "INSERT INTO transactions (account_id, description, category, amount_cents, status, " +
      "occurred_at, reference, counterparty, created_by, created_at) " +
      "SELECT ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ? WHERE " + g.sql,
    [
      opts.accountId,
      String(opts.description || "").slice(0, 100),
      opts.category || "General",
      opts.amountCents,
      opts.now,
      newReference(),
      opts.counterparty || "",
      opts.createdBy ?? null,
      opts.now,
      ...g.params,
    ],
  );
}

async function fetchWire(db, wireId) {
  return await first(
    db,
    "SELECT w.*, u.name AS owner_name, u.email AS owner_email, " +
      "a.name AS account_name, a.last4 AS sender_last4 " +
      "FROM wire_requests w JOIN users u ON u.id = w.user_id " +
      "JOIN accounts a ON a.id = w.account_id WHERE w.id = ?",
    [wireId],
  );
}

async function fetchCardRequest(db, requestId) {
  return await first(
    db,
    "SELECT r.*, u.name AS owner_name, u.email AS owner_email, a.last4 AS account_last4 " +
      "FROM card_requests r JOIN users u ON u.id = r.user_id " +
      "LEFT JOIN accounts a ON a.id = r.account_id WHERE r.id = ?",
    [requestId],
  );
}

async function fetchLoan(db, loanId) {
  return await first(
    db,
    "SELECT l.*, u.name AS owner_name, u.email AS owner_email, " +
      "a.name AS account_name, a.last4 AS account_last4 " +
      "FROM loans l JOIN users u ON u.id = l.user_id " +
      "JOIN accounts a ON a.id = l.account_id WHERE l.id = ?",
    [loanId],
  );
}

export async function adminWireDecide(ctx, wireId) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const action = data.action;
  if (action !== "approve" && action !== "decline") throw new ApiError(400, "Choose approve or decline.");
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM wire_requests WHERE id = ?", [wireId]);
  if (!row) throw new ApiError(404, "Wire not found.");
  if (row.status !== "pending") throw new ApiError(400, "This wire has already been decided.");

  if (action === "decline") {
    const now = isoNow();
    const token = newDecisionToken();
    const g = guarded("wire_requests", wireId, token);
    const batch = [
      prep(
        db,
        "UPDATE wire_requests SET status = 'declined', decided_at = ?, decided_by = ?, decision_token = ? " +
          "WHERE id = ? AND status = 'pending'",
        [now, admin.id, token, wireId],
      ),
      prep(
        db,
        `DELETE FROM transactions WHERE id = ? AND status = 'pending' AND ${g.sql}`,
        [row.transaction_id ?? null, ...g.params],
      ),
      prepNotify(
        db, row.user_id, "Wire transfer not completed",
        `${amount2(row.amount_cents)} to ${row.recipient_name} was not sent.`,
        "wire", now,
      ),
      prepAudit(
        db, admin.id, "declined wire", "wire", wireId,
        `${row.recipient_name} · ${amount2(row.amount_cents)}`, now,
      ),
    ];
    const results = await db.batch(batch);
    if (changed(results[0]) === 0) {
      const fresh = await first(db, "SELECT status FROM wire_requests WHERE id = ?", [wireId]);
      if (!fresh) throw new ApiError(404, "Wire not found.");
      throw new ApiError(400, "This wire has already been decided.");
    }
    return ctx.json(200, { wire: wireJson(await fetchWire(db, wireId), true) });
  }

  const account = await first(db, "SELECT * FROM accounts WHERE id = ?", [row.account_id]);
  if (!account) throw new ApiError(404, "Account not found.");
  if (account.status !== "active" || account.type === "card") {
    throw new ApiError(400, "The account is not available for this wire.");
  }
  if (account.balance_cents < row.amount_cents) {
    throw new ApiError(400, "The account does not have enough money for this wire.");
  }
  const now = isoNow();
  const token = newDecisionToken();
  const g = guarded("wire_requests", wireId, token);
  const description = `Wire to ${row.recipient_name} · ${row.bank_name} ••${row.account_last4}`.slice(0, 100);
  const batch = [
    prep(
      db,
      "UPDATE wire_requests SET status = 'sent', decided_at = ?, decided_by = ?, decision_token = ? " +
        "WHERE id = ? AND status = 'pending' AND EXISTS (SELECT 1 FROM accounts " +
        "WHERE id = wire_requests.account_id AND status = 'active' AND type != 'card' " +
        "AND balance_cents >= wire_requests.amount_cents)",
      [now, admin.id, token, wireId],
    ),
    prep(
      db,
      "UPDATE accounts SET balance_cents = balance_cents - ?, updated_at = ? WHERE id = ? AND " + g.sql,
      [row.amount_cents, now, account.id, ...g.params],
    ),
    ...guardInsertTransaction(db, "wire_requests", wireId, token, {
      transactionId: row.transaction_id,
      accountId: account.id,
      description,
      category: "Transfers",
      amountCents: -row.amount_cents,
      counterparty: row.recipient_name,
      createdBy: admin.id,
      now,
    }),
    prepNotify(
      db, row.user_id, "Wire transfer sent",
      `${amount2(row.amount_cents)} was sent to ${row.recipient_name} at ${row.bank_name}.`,
      "wire", now,
    ),
    prepAudit(
      db, admin.id, "sent wire", "wire", wireId,
      `${row.recipient_name} · ${row.bank_name} ••${row.account_last4} · ${amount2(row.amount_cents)}`, now,
    ),
  ];
  const results = await db.batch(batch);
  if (changed(results[0]) === 0) {
    const fresh = await first(db, "SELECT * FROM wire_requests WHERE id = ?", [wireId]);
    if (!fresh) throw new ApiError(404, "Wire not found.");
    if (fresh.status !== "pending") throw new ApiError(400, "This wire has already been decided.");
    const acc = await first(db, "SELECT * FROM accounts WHERE id = ?", [fresh.account_id]);
    if (!acc) throw new ApiError(404, "Account not found.");
    if (acc.status !== "active" || acc.type === "card") {
      throw new ApiError(400, "The account is not available for this wire.");
    }
    throw new ApiError(400, "The account does not have enough money for this wire.");
  }
  return ctx.json(200, { wire: wireJson(await fetchWire(db, wireId), true) });
}

export async function adminCardRequestDecide(ctx, requestId) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const action = data.action;
  if (action !== "approve" && action !== "decline") throw new ApiError(400, "Choose approve or decline.");
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM card_requests WHERE id = ?", [requestId]);
  if (!row) throw new ApiError(404, "Card request not found.");
  if (row.status !== "pending") throw new ApiError(400, "This card request has already been decided.");

  if (action === "decline") {
    const now = isoNow();
    const token = newDecisionToken();
    const batch = [
      prep(
        db,
        "UPDATE card_requests SET status = 'declined', decided_at = ?, decided_by = ?, decision_token = ? " +
          "WHERE id = ? AND status = 'pending'",
        [now, admin.id, token, requestId],
      ),
      prepNotify(
        db, row.user_id, "Card request not completed",
        "Your card request could not be completed. You can request one again later.",
        "card", now,
      ),
      prepAudit(
        db, admin.id, "declined card request", "card_request", requestId,
        row.cardholder_name, now,
      ),
    ];
    const results = await db.batch(batch);
    if (changed(results[0]) === 0) {
      const fresh = await first(db, "SELECT status FROM card_requests WHERE id = ?", [requestId]);
      if (!fresh) throw new ApiError(404, "Card request not found.");
      throw new ApiError(400, "This card request has already been decided.");
    }
    return ctx.json(200, { cardRequest: cardRequestJson(await fetchCardRequest(db, requestId)) });
  }

  const existing = await first(
    db,
    "SELECT 1 AS found FROM accounts WHERE user_id = ? AND type = 'card' AND status != 'closed'",
    [row.user_id],
  );
  if (existing) throw new ApiError(400, "This customer already has a card.");
  const limitRaw = "creditLimitCents" in data ? data.creditLimitCents : 0;
  const limit = cleanInt(limitRaw, "Credit limit", 0, 9_000_000_000);
  const brand = row.brand || "other";
  const label = CARD_BRAND_NAMES[brand] || "Futurebank";
  const cardName = `${label} card`;

  let results = null;
  let token = null;
  let last4 = null;
  let accountNumber = null;
  let now = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    now = isoNow();
    token = newDecisionToken();
    last4 = await allocateLast4(db);
    accountNumber = await newAccountNumber(db);
    const expiry = newCardExpiry();
    const g = guarded("card_requests", requestId, token);
    const batch = [
      prep(
        db,
        "UPDATE card_requests SET status = 'approved', decided_at = ?, decided_by = ?, decision_token = ? " +
          "WHERE id = ? AND status = 'pending' AND NOT EXISTS (SELECT 1 FROM accounts " +
          "WHERE user_id = card_requests.user_id AND type = 'card' AND status != 'closed')",
        [now, admin.id, token, requestId],
      ),
      prep(
        db,
        "INSERT INTO accounts (user_id, name, type, last4, account_number, balance_cents, " +
          "credit_limit_cents, status, cardholder_name, card_brand, card_expiry, meta, created_at, updated_at) " +
          "SELECT cr.user_id, ?, 'card', ?, ?, 0, ?, 'active', cr.cardholder_name, ?, ?, '', ?, ? " +
          "FROM card_requests cr WHERE cr.id = ? AND cr.decision_token = ?",
        [cardName, last4, accountNumber, limit, brand, expiry, now, now, requestId, token],
      ),
      prep(
        db,
        "UPDATE card_requests SET account_id = (SELECT id FROM accounts WHERE account_number = ?) " +
          "WHERE id = ? AND decision_token = ?",
        [accountNumber, requestId, token],
      ),
      prepNotify(
        db, row.user_id, "Your card is ready",
        `${cardName} ••${last4} is now in your account.`,
        "card", now,
      ),
      prepAudit(
        db, admin.id, "approved card request", "card_request", requestId,
        `${row.cardholder_name} · ${cardName} ••${last4}`, now,
      ),
    ];
    try {
      results = await db.batch(batch);
      break;
    } catch (err) {
      if (attempt < 4 && /UNIQUE/i.test(String((err && err.message) || err))) continue;
      throw err;
    }
  }
  if (!results || changed(results[0]) === 0) {
    const fresh = await first(db, "SELECT * FROM card_requests WHERE id = ?", [requestId]);
    if (!fresh) throw new ApiError(404, "Card request not found.");
    if (fresh.status !== "pending") throw new ApiError(400, "This card request has already been decided.");
    const card = await first(
      db,
      "SELECT 1 AS found FROM accounts WHERE user_id = ? AND type = 'card' AND status != 'closed'",
      [fresh.user_id],
    );
    if (card) throw new ApiError(400, "This customer already has a card.");
    throw new ApiError(400, "This card request has already been decided.");
  }
  return ctx.json(200, { cardRequest: cardRequestJson(await fetchCardRequest(db, requestId)) });
}

export async function adminLoanDecide(ctx, loanId) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const action = data.action;
  if (action !== "approve" && action !== "decline") throw new ApiError(400, "Choose approve or decline.");
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM loans WHERE id = ?", [loanId]);
  if (!row) throw new ApiError(404, "Loan not found.");
  if (row.status !== "pending") throw new ApiError(400, "This loan has already been decided.");

  if (action === "decline") {
    const now = isoNow();
    const token = newDecisionToken();
    const batch = [
      prep(
        db,
        "UPDATE loans SET status = 'declined', decided_by = ?, decision_token = ? " +
          "WHERE id = ? AND status = 'pending'",
        [admin.id, token, loanId],
      ),
      prepNotify(
        db, row.user_id, "Loan request not completed",
        `Your request for ${amount2(row.principal_cents)} could not be completed.`,
        "loan", now,
      ),
      prepAudit(
        db, admin.id, "declined loan", "loan", loanId,
        amount2(row.principal_cents), now,
      ),
    ];
    const results = await db.batch(batch);
    if (changed(results[0]) === 0) {
      const fresh = await first(db, "SELECT status FROM loans WHERE id = ?", [loanId]);
      if (!fresh) throw new ApiError(404, "Loan not found.");
      throw new ApiError(400, "This loan has already been decided.");
    }
    return ctx.json(200, { loan: loanJson(await fetchLoan(db, loanId)) });
  }

  const account = await first(db, "SELECT * FROM accounts WHERE id = ?", [row.account_id]);
  if (!account) throw new ApiError(404, "Account not found.");
  if (account.status !== "active" || account.type === "card") {
    throw new ApiError(400, "The account is not available for this loan.");
  }
  const now = isoNow();
  const token = newDecisionToken();
  const g = guarded("loans", loanId, token);
  const nextDue = iso(new Date(new Date(now).getTime() + 30 * 86400_000));
  const batch = [
    prep(
      db,
      "UPDATE loans SET status = 'approved', balance_cents = principal_cents, approved_at = ?, " +
        "next_due_at = ?, decided_by = ?, decision_token = ? " +
        "WHERE id = ? AND status = 'pending' AND EXISTS (SELECT 1 FROM accounts " +
        "WHERE id = loans.account_id AND status = 'active' AND type != 'card')",
      [now, nextDue, admin.id, token, loanId],
    ),
    prep(
      db,
      "UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ? AND " + g.sql,
      [row.principal_cents, now, account.id, ...g.params],
    ),
    guardInsertPlainTransaction(db, "loans", loanId, token, {
      accountId: account.id,
      description: "Loan proceeds",
      category: "Loans",
      amountCents: row.principal_cents,
      counterparty: "Futurebank loan",
      createdBy: admin.id,
      now,
    }),
    prepNotify(
      db, row.user_id, "Loan funds added",
      `${amount2(row.principal_cents)} was added to ${account.name}.`,
      "loan", now,
    ),
    prepAudit(
      db, admin.id, "approved loan", "loan", loanId,
      `${amount2(row.principal_cents)} · ${row.term_months} months`, now,
    ),
  ];
  const results = await db.batch(batch);
  if (changed(results[0]) === 0) {
    const fresh = await first(db, "SELECT * FROM loans WHERE id = ?", [loanId]);
    if (!fresh) throw new ApiError(404, "Loan not found.");
    if (fresh.status !== "pending") throw new ApiError(400, "This loan has already been decided.");
    const acc = await first(db, "SELECT * FROM accounts WHERE id = ?", [fresh.account_id]);
    if (!acc) throw new ApiError(404, "Account not found.");
    throw new ApiError(400, "The account is not available for this loan.");
  }
  return ctx.json(200, { loan: loanJson(await fetchLoan(db, loanId)) });
}

export async function adminDepositReview(ctx, depositId) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const status = data.status;
  if (status !== "approved" && status !== "rejected") {
    throw new ApiError(400, "Choose approved or rejected.");
  }
  const sender = cleanText(data.senderName, "Sender name", 80);
  const db = ctx.db;
  const deposit = await first(db, "SELECT * FROM deposits WHERE id = ?", [depositId]);
  if (!deposit) throw new ApiError(404, "Deposit not found.");
  if (deposit.status !== "pending") throw new ApiError(400, "This deposit has already been reviewed.");
  const account = await first(db, "SELECT * FROM accounts WHERE id = ?", [deposit.account_id]);
  if (!account) throw new ApiError(404, "Account not found.");
  if (status === "approved" && account.status === "closed") {
    throw new ApiError(400, "The destination account is closed.");
  }
  const now = isoNow();
  const token = newDecisionToken();
  const g = guarded("deposits", depositId, token);
  let claimSql =
    "UPDATE deposits SET status = ?, reviewed_at = ?, reviewed_by = ?, sender_name = ?, decision_token = ? " +
    "WHERE id = ? AND status = 'pending'";
  if (status === "approved") {
    claimSql +=
      " AND EXISTS (SELECT 1 FROM accounts WHERE id = deposits.account_id AND status != 'closed')";
  }
  const batch = [
    prep(db, claimSql, [status, now, admin.id, sender, token, depositId]),
  ];
  if (status === "approved") {
    const reference = deposit.check_number ? ` ••${deposit.check_number}` : "";
    const label = sender ? `Deposit from ${sender}` : "Mobile deposit";
    batch.push(
      prep(
        db,
        "UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ? AND " + g.sql,
        [deposit.amount_cents, now, account.id, ...g.params],
      ),
    );
    batch.push(
      guardInsertPlainTransaction(db, "deposits", depositId, token, {
        accountId: account.id,
        description: `${label}${reference}`.slice(0, 100),
        category: "Deposit",
        amountCents: deposit.amount_cents,
        counterparty: sender,
        createdBy: admin.id,
        now,
      }),
    );
  }
  batch.push(
    prepNotify(
      db, deposit.user_id,
      status === "approved" ? "Deposit cleared" : "Deposit not completed",
      status === "approved"
        ? `${amount2(deposit.amount_cents)} was added to ${account.name}.`
        : `Your ${amount2(deposit.amount_cents)} deposit could not be completed. Contact support for details.`,
      "deposit", now,
    ),
  );
  batch.push(
    prepAudit(
      db, admin.id, `${status} deposit`, "deposit", depositId,
      `${deposit.amount_cents} cents · account ${deposit.account_id}`, now,
    ),
  );
  const results = await db.batch(batch);
  if (changed(results[0]) === 0) {
    const fresh = await first(db, "SELECT * FROM deposits WHERE id = ?", [depositId]);
    if (!fresh) throw new ApiError(404, "Deposit not found.");
    if (fresh.status !== "pending") throw new ApiError(400, "This deposit has already been reviewed.");
    const acc = await first(db, "SELECT * FROM accounts WHERE id = ?", [fresh.account_id]);
    if (!acc) throw new ApiError(404, "Account not found.");
    throw new ApiError(400, "The destination account is closed.");
  }
  return ctx.json(200, { ok: true });
}

export async function adminWireList(ctx) {
  await ctx.requireUser("admin");
  const rows = await ctx.db.prepare(
    "SELECT w.*, u.name AS owner_name, u.email AS owner_email, " +
      "a.name AS account_name, a.last4 AS sender_last4 " +
      "FROM wire_requests w JOIN users u ON u.id = w.user_id " +
      "JOIN accounts a ON a.id = w.account_id " +
      "ORDER BY CASE w.status WHEN 'pending' THEN 0 ELSE 1 END, w.created_at DESC, w.id DESC",
  ).all().then((r) => (r && r.results) || []);
  return ctx.json(200, { wires: rows.map((row) => wireJson(row, true)) });
}

export async function adminCardRequestList(ctx) {
  await ctx.requireUser("admin");
  const res = await ctx.db.prepare(
    "SELECT r.*, u.name AS owner_name, u.email AS owner_email, a.last4 AS account_last4 " +
      "FROM card_requests r JOIN users u ON u.id = r.user_id " +
      "LEFT JOIN accounts a ON a.id = r.account_id " +
      "ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.id DESC",
  ).all();
  const rows = (res && res.results) || [];
  return ctx.json(200, { cardRequests: rows.map(cardRequestJson) });
}

export async function adminLoanList(ctx) {
  await ctx.requireUser("admin");
  const res = await ctx.db.prepare(
    "SELECT l.*, u.name AS owner_name, u.email AS owner_email, " +
      "a.name AS account_name, a.last4 AS account_last4 " +
      "FROM loans l JOIN users u ON u.id = l.user_id " +
      "JOIN accounts a ON a.id = l.account_id " +
      "ORDER BY CASE l.status WHEN 'pending' THEN 0 ELSE 1 END, l.created_at DESC, l.id DESC",
  ).all();
  const rows = (res && res.results) || [];
  return ctx.json(200, { loans: rows.map(loanJson) });
}

export async function adminDepositList(ctx) {
  await ctx.requireUser("admin");
  const res = await ctx.db.prepare(
    "SELECT d.*, a.name AS account_name, a.last4 AS account_last4, " +
      "u.name AS owner_name, u.email AS owner_email FROM deposits d " +
      "JOIN accounts a ON a.id = d.account_id JOIN users u ON u.id = d.user_id " +
      "ORDER BY CASE d.status WHEN 'pending' THEN 0 ELSE 1 END, d.created_at DESC",
  ).all();
  const rows = (res && res.results) || [];
  return ctx.json(200, { deposits: rows.map(depositJson) });
}
