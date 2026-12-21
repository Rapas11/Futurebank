import {
  ApiError,
  MONEY_REQUEST_SELECT,
  amount2,
  first,
  iso,
  isoNow,
  moneyRequestJson,
  newDecisionToken,
  newReference,
  prep,
  prepAudit,
  prepNotify,
} from "./shared.js";

function changed(result) {
  const meta = result && result.meta;
  const changes = meta && meta.changes !== undefined ? meta.changes : result && result.changes;
  return Number(changes || 0);
}

function intComma(value) {
  return String(Math.trunc(Number(value) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function titleCase(text) {
  return String(text || "")
    .split(/\s+/)
    .map((word) => (word ? word[0].toUpperCase() + word.slice(1).toLowerCase() : word))
    .join(" ");
}

function signed(n) {
  return `${n >= 0 ? "+" : ""}${n}`;
}

const KIND_LABELS = {
  transfer: "transfer",
  payment: "payment",
  send: "transfer",
  external: "external transfer",
  loan_repay: "loan payment",
  scheduled: "scheduled payment",
  rewards: "rewards redemption",
};

const NOTIFY_KINDS = {
  transfer: "payment",
  payment: "payment",
  send: "payment",
  external: "payment",
  scheduled: "payment",
  loan_repay: "loan",
  rewards: "rewards",
};

function guard(table, id, token) {
  return {
    sql: `EXISTS (SELECT 1 FROM ${table} WHERE id = ? AND decision_token = ?)`,
    params: [id, token],
  };
}

function guardedInsertTransaction(db, requestId, token, opts) {
  const g = guard("money_requests", requestId, token);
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

function guardedNewTransaction(db, requestId, token, opts) {
  const g = guard("money_requests", requestId, token);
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

async function fetchMoneyRequest(db, requestId) {
  return await first(db, MONEY_REQUEST_SELECT + "WHERE m.id = ?", [requestId]);
}

async function validateApproval(db, req) {
  const kind = req.kind;
  let account = null;
  if (req.account_id) {
    account = await first(db, "SELECT * FROM accounts WHERE id = ?", [req.account_id]);
  }
  if (!account) throw new ApiError(404, "Account not found.");
  if (account.status !== "active" || account.type === "card") {
    throw new ApiError(400, "The account is not available for this request.");
  }
  if (kind !== "rewards" && account.balance_cents < req.amount_cents) {
    throw new ApiError(400, "The account does not have enough money for this request.");
  }
  let target = null;
  let recipient = null;
  let loan = null;
  if (kind === "transfer") {
    target = await first(db, "SELECT * FROM accounts WHERE id = ?", [req.to_account_id]);
    if (!target) throw new ApiError(404, "Destination account not found.");
    if (target.status !== "active" || target.type === "card") {
      throw new ApiError(400, "The destination account is not available.");
    }
  } else if (kind === "send") {
    target = await first(db, "SELECT * FROM accounts WHERE id = ?", [req.to_account_id]);
    if (!target) throw new ApiError(404, "Destination account not found.");
    if (target.status !== "active" || target.type === "card") {
      throw new ApiError(400, "The destination account is not available.");
    }
    recipient = await first(db, "SELECT * FROM users WHERE id = ?", [req.recipient_user_id]);
    if (!recipient || recipient.status !== "active") {
      throw new ApiError(400, "The recipient is not available right now.");
    }
  } else if (kind === "loan_repay") {
    loan = await first(db, "SELECT * FROM loans WHERE id = ?", [req.loan_id]);
    if (!loan || loan.status !== "approved") {
      throw new ApiError(400, "This loan is no longer open for payments.");
    }
  }
  return { account, target, recipient, loan };
}

async function diagnoseApprovalFailure(db, requestId) {
  const fresh = await first(db, "SELECT * FROM money_requests WHERE id = ?", [requestId]);
  if (!fresh) throw new ApiError(404, "Payment request not found.");
  if (fresh.status !== "pending") throw new ApiError(400, "This request has already been decided.");
  await validateApproval(db, fresh);
  throw new ApiError(400, "This request has already been decided.");
}

export async function adminMoneyRequestList(ctx) {
  await ctx.requireUser("admin");
  const res = await ctx.db
    .prepare(
      MONEY_REQUEST_SELECT +
        "ORDER BY CASE m.status WHEN 'pending' THEN 0 ELSE 1 END, " +
        "m.created_at DESC, m.id DESC LIMIT 300",
    )
    .all();
  const rows = (res && res.results) || [];
  return ctx.json(200, { moneyRequests: rows.map(moneyRequestJson) });
}

export async function adminMoneyRequestDecide(ctx, requestId) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const action = data.action;
  if (action !== "approve" && action !== "decline") throw new ApiError(400, "Choose approve or decline.");
  const db = ctx.db;
  const req = await first(db, "SELECT * FROM money_requests WHERE id = ?", [requestId]);
  if (!req) throw new ApiError(404, "Payment request not found.");
  if (req.status !== "pending") throw new ApiError(400, "This request has already been decided.");
  const owner = await first(db, "SELECT * FROM users WHERE id = ?", [req.user_id]);
  if (!owner) throw new ApiError(404, "Customer not found.");
  const kind = req.kind;
  const amount = req.amount_cents;
  const amountLabel = amount2(amount);
  const pointsLabel = intComma(req.points);
  const label = KIND_LABELS[kind] || kind;
  const notifyKind = NOTIFY_KINDS[kind] || "account";
  const now = isoNow();
  let detail = `${owner.email} · ${amountLabel}`;
  if (kind === "rewards") detail += ` · ${pointsLabel} points`;

  if (action === "decline") {
    let title;
    let body;
    if (kind === "rewards") {
      title = "Rewards request not completed";
      body = `${pointsLabel} points were returned to your rewards balance.`;
    } else if (kind === "payment") {
      title = "Payment not completed";
      body =
        `Your payment of ${amountLabel} to ${req.counterparty} could not be completed. ` +
        "No money left your account.";
    } else if (kind === "scheduled") {
      title = "Scheduled payment not completed";
      body =
        `Your scheduled payment of ${amountLabel} to ${req.counterparty} could not be completed. ` +
        "No money left your account.";
    } else if (kind === "loan_repay") {
      title = "Loan payment not completed";
      body =
        `Your loan payment of ${amountLabel} could not be completed. ` +
        "No money left your account.";
    } else if (kind === "transfer" || kind === "send" || kind === "external") {
      const recipient = kind !== "transfer" ? req.counterparty : "";
      const targetText = recipient ? ` to ${recipient}` : "";
      title = "Transfer not completed";
      body =
        `Your transfer of ${amountLabel}${targetText} could not be completed. ` +
        "No money left your account.";
    } else {
      title = "Request not completed";
      body = `Your request for ${amountLabel} could not be completed.`;
    }
    const token = newDecisionToken();
    const g = guard("money_requests", requestId, token);
    const batch = [
      prep(
        db,
        "UPDATE money_requests SET status = 'declined', decided_at = ?, decided_by = ?, decision_token = ? " +
          "WHERE id = ? AND status = 'pending'",
        [now, admin.id, token, requestId],
      ),
      prep(
        db,
        `DELETE FROM transactions WHERE id = ? AND status = 'pending' AND ${g.sql}`,
        [req.transaction_id ?? null, ...g.params],
      ),
    ];
    if (kind === "rewards") {
      batch.push(
        prep(
          db,
          `UPDATE users SET reward_points = reward_points + ? WHERE id = ? AND ${g.sql}`,
          [req.points, req.user_id, ...g.params],
        ),
      );
    }
    batch.push(
      prepNotify(db, req.user_id, title, body, notifyKind, now),
      prepAudit(db, admin.id, `declined ${label}`, "money_request", requestId, detail, now),
    );
    const results = await db.batch(batch);
    if (changed(results[0]) === 0) {
      const fresh = await first(db, "SELECT status FROM money_requests WHERE id = ?", [requestId]);
      if (!fresh) throw new ApiError(404, "Payment request not found.");
      throw new ApiError(400, "This request has already been decided.");
    }
    return ctx.json(200, { moneyRequest: moneyRequestJson(await fetchMoneyRequest(db, requestId)) });
  }

  const { account, target, recipient, loan } = await validateApproval(db, req);
  const token = newDecisionToken();
  const g = guard("money_requests", requestId, token);
  let claimSql =
    "UPDATE money_requests SET status = 'completed', decided_at = ?, decided_by = ?, decision_token = ? " +
    "WHERE id = ? AND status = 'pending'";
  if (kind === "rewards") {
    claimSql +=
      " AND EXISTS (SELECT 1 FROM accounts WHERE id = money_requests.account_id " +
      "AND status = 'active' AND type != 'card')";
  } else {
    claimSql +=
      " AND EXISTS (SELECT 1 FROM accounts WHERE id = money_requests.account_id " +
      "AND status = 'active' AND type != 'card' AND balance_cents >= money_requests.amount_cents)";
  }
  if (kind === "transfer" || kind === "send") {
    claimSql +=
      " AND EXISTS (SELECT 1 FROM accounts t WHERE t.id = money_requests.to_account_id " +
      "AND t.status = 'active' AND t.type != 'card')";
  }
  if (kind === "send") {
    claimSql +=
      " AND EXISTS (SELECT 1 FROM users ru WHERE ru.id = money_requests.recipient_user_id " +
      "AND ru.status = 'active')";
  }
  if (kind === "loan_repay") {
    claimSql +=
      " AND EXISTS (SELECT 1 FROM loans l WHERE l.id = money_requests.loan_id AND l.status = 'approved')";
  }

  const batch = [prep(db, claimSql, [now, admin.id, token, requestId])];
  if (kind === "rewards") {
    batch.push(
      prep(
        db,
        `UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ? AND ${g.sql}`,
        [amount, now, account.id, ...g.params],
      ),
    );
  } else {
    batch.push(
      prep(
        db,
        `UPDATE accounts SET balance_cents = balance_cents - ?, updated_at = ? WHERE id = ? AND ${g.sql}`,
        [amount, now, account.id, ...g.params],
      ),
    );
  }
  batch.push(
    ...guardedInsertTransaction(db, requestId, token, {
      transactionId: req.transaction_id,
      accountId: account.id,
      description: req.description || `${titleCase(label)} request`,
      category: req.category || "General",
      amountCents: kind === "rewards" ? amount : -amount,
      counterparty: req.counterparty || "",
      createdBy: req.user_id,
      now,
    }),
  );

  if (kind === "transfer") {
    batch.push(
      prep(
        db,
        `UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ? AND ${g.sql}`,
        [amount, now, target.id, ...g.params],
      ),
    );
    batch.push(
      guardedNewTransaction(db, requestId, token, {
        accountId: target.id,
        description: `Transfer from ${account.name}`,
        category: "Transfer",
        amountCents: amount,
        counterparty: "",
        createdBy: owner.id,
        now,
      }),
    );
  } else if (kind === "send") {
    batch.push(
      prep(
        db,
        `UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ? AND ${g.sql}`,
        [amount, now, target.id, ...g.params],
      ),
    );
    batch.push(
      guardedNewTransaction(db, requestId, token, {
        accountId: target.id,
        description: `Received from ${owner.name}`,
        category: "Transfers",
        amountCents: amount,
        counterparty: owner.name,
        createdBy: owner.id,
        now,
      }),
    );
    batch.push(
      prepNotify(
        db, recipient.id, "Money received",
        `${owner.name} sent ${amountLabel} to your ${target.name}.`,
        "payment", now,
      ),
    );
    if (owner.activity_alerts) {
      batch.push(
        prepNotify(
          db, owner.id, "Transfer sent",
          `${amountLabel} sent to ${recipient.name} from ${account.name}.`,
          "payment", now,
        ),
      );
    }
  } else if (kind === "external") {
    batch.push(
      prepNotify(
        db, req.user_id, "External transfer sent",
        `${amountLabel} was sent to ${req.counterparty}.`,
        "payment", now,
      ),
    );
  } else if (kind === "scheduled") {
    batch.push(
      prepNotify(
        db, req.user_id, "Scheduled payment sent",
        `${amountLabel} was paid to ${req.counterparty} from ${account.name}.`,
        "payment", now,
      ),
    );
  } else if (kind === "loan_repay") {
    const remaining = Math.max(0, loan.balance_cents - amount);
    if (remaining <= 0) {
      batch.push(
        prep(
          db,
          `UPDATE loans SET balance_cents = 0, status = 'repaid', next_due_at = NULL ` +
            `WHERE id = ? AND ${g.sql}`,
          [loan.id, ...g.params],
        ),
      );
      batch.push(
        prepNotify(
          db, req.user_id, "Loan repaid",
          `You have repaid your ${amount2(loan.principal_cents)} loan in full.`,
          "loan", now,
        ),
      );
    } else {
      const nextDue = iso(new Date(new Date(now).getTime() + 30 * 86400_000));
      batch.push(
        prep(
          db,
          `UPDATE loans SET balance_cents = ?, next_due_at = ? WHERE id = ? AND ${g.sql}`,
          [remaining, nextDue, loan.id, ...g.params],
        ),
      );
      batch.push(
        prepNotify(
          db, req.user_id, "Loan payment received",
          `${amountLabel} was applied to your loan.`,
          "loan", now,
        ),
      );
    }
  } else if (kind === "rewards") {
    batch.push(
      prep(
        db,
        "INSERT INTO redemptions (user_id, points, amount_cents, account_id, created_at) " +
          "SELECT ?, ?, ?, ?, ? WHERE " + g.sql,
        [req.user_id, req.points, amount, account.id, now, ...g.params],
      ),
    );
    batch.push(
      prepNotify(
        db, req.user_id, "Rewards redeemed",
        `${pointsLabel} points became ${amountLabel} in ${account.name}.`,
        "rewards", now,
      ),
    );
  }
  batch.push(
    prepAudit(db, admin.id, `approved ${label}`, "money_request", requestId, detail, now),
  );
  const results = await db.batch(batch);
  if (changed(results[0]) === 0) {
    await diagnoseApprovalFailure(db, requestId);
  }
  return ctx.json(200, { moneyRequest: moneyRequestJson(await fetchMoneyRequest(db, requestId)) });
}
