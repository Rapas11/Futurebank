import {
  ApiError,
  all,
  amount2,
  audit,
  cleanInt,
  cleanText,
  first,
  insertId,
  iso,
  isoNow,
  newDecisionToken,
  newReference,
  notify,
  prep,
  prepAudit,
  prepNotify,
  run,
} from "./shared.js";
import { checkPin } from "./guards.js";

const PLAN_ACCENTS = ["emerald", "navy", "blue", "violet", "amber", "slate"];
const PLAN_ICONS = ["trend", "building", "chart", "coins", "pie", "sparkle"];
const FUNDING_SESSION_MINUTES = 10;
const FUNDING_SESSION_MS = FUNDING_SESSION_MINUTES * 60_000;

const DEFAULT_FUNDING_DETAILS = {
  bank_name: "Meridian Trust Bank",
  account_holder: "Futurebank Investments",
  account_number: "0048127395",
  routing_number: "021000021",
  swift_code: "MRTBUS33",
  instructions:
    "Send a bank transfer for the exact amount shown, then submit the transfer details below. Include your reference so your deposit can be matched. Deposits are credited to your investment wallet once processing is complete.",
};

// ------------------------------------------------------------------ mappers

export function investmentPlanJson(row) {
  return {
    id: row.id,
    name: row.name,
    tagline: row.tagline,
    investCents: row.invest_cents,
    payoutCents: row.payout_cents,
    termDays: row.term_days,
    accent: row.accent,
    icon: row.icon || "trend",
    enabled: Boolean(row.enabled),
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function walletTransferJson(row) {
  const data = {
    id: row.id,
    userId: row.user_id,
    accountId: row.account_id,
    direction: row.direction,
    amountCents: row.amount_cents,
    status: row.status,
    transactionId: row.transaction_id,
    fundingSessionId: row.funding_session_id ?? null,
    senderName: row.sender_name || "",
    senderBank: row.sender_bank || "",
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
  if ("account_name" in row) {
    data.accountName = row.account_name || "";
    data.accountLast4 = row.account_last4 || "";
  }
  if (row.reference) data.reference = row.reference;
  else if ("transfer_reference" in row) data.reference = row.transfer_reference || "";
  else data.reference = "";
  if ("owner_name" in row) {
    data.ownerName = row.owner_name;
    data.ownerEmail = row.owner_email;
  }
  return data;
}

export function fundingDetailsJson(row) {
  return {
    bankName: row.bank_name,
    accountHolder: row.account_holder,
    accountNumber: row.account_number,
    routingNumber: row.routing_number,
    swiftCode: row.swift_code || "",
    instructions: row.instructions || "",
    updatedAt: row.updated_at,
  };
}

export function adminFundingDetailsJson(row) {
  return {
    ...fundingDetailsJson(row),
    updatedBy: row.updated_by ?? null,
  };
}

export function fundingSessionJson(row) {
  return {
    id: row.id,
    reference: row.reference,
    status: row.status,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    usedAt: row.used_at || null,
  };
}

export function investmentJson(row) {
  const data = {
    id: row.id,
    userId: row.user_id,
    planId: row.plan_id,
    planName: row.plan_name,
    investCents: row.invest_cents,
    payoutCents: row.payout_cents,
    termDays: row.term_days,
    status: row.status,
    reference: row.reference,
    createdAt: row.created_at,
    startedAt: row.started_at,
    maturesAt: row.matures_at,
    maturedAt: row.matured_at,
    decidedAt: row.decided_at,
  };
  if ("owner_name" in row) {
    data.ownerName = row.owner_name;
    data.ownerEmail = row.owner_email;
  }
  return data;
}

export async function investmentWalletSummary(db, userId) {
  const wallet = await first(db, "SELECT * FROM investment_wallets WHERE user_id = ?", [userId]);
  const balance = Math.max(0, Number((wallet && wallet.balance_cents) || 0));
  const transferRow = await first(
    db,
    "SELECT COALESCE(SUM(CASE WHEN direction = 'deposit' THEN amount_cents ELSE 0 END), 0) AS pending_deposits, " +
      "COALESCE(SUM(CASE WHEN direction = 'withdraw' THEN amount_cents ELSE 0 END), 0) AS pending_withdrawals " +
      "FROM investment_transfers WHERE user_id = ? AND status = 'pending'",
    [userId],
  );
  const invRow = await first(
    db,
    "SELECT COALESCE(SUM(CASE WHEN status = 'pending' THEN invest_cents ELSE 0 END), 0) AS pending_investments, " +
      "COALESCE(SUM(CASE WHEN status = 'active' THEN invest_cents ELSE 0 END), 0) AS active_invested, " +
      "COALESCE(SUM(CASE WHEN status = 'active' THEN payout_cents ELSE 0 END), 0) AS active_payout " +
      "FROM investments WHERE user_id = ?",
    [userId],
  );
  const pendingDepositCents = Math.max(0, Number((transferRow && transferRow.pending_deposits) || 0));
  const pendingWithdrawalCents = Math.max(0, Number((transferRow && transferRow.pending_withdrawals) || 0));
  const pendingInvestmentCents = Math.max(0, Number((invRow && invRow.pending_investments) || 0));
  return {
    balanceCents: balance,
    availableCents: Math.max(0, balance - pendingWithdrawalCents - pendingInvestmentCents),
    pendingDepositCents,
    pendingWithdrawalCents,
    pendingInvestmentCents,
    activeInvestCents: Math.max(0, Number((invRow && invRow.active_invested) || 0)),
    activePayoutCents: Math.max(0, Number((invRow && invRow.active_payout) || 0)),
  };
}

// ------------------------------------------------------------------ helpers

function changed(result) {
  const meta = result && result.meta;
  const changes = meta && meta.changes !== undefined ? meta.changes : result && result.changes;
  return Number(changes || 0);
}

function guard(table, id, token) {
  return {
    sql: `EXISTS (SELECT 1 FROM ${table} WHERE id = ? AND decision_token = ?)`,
    params: [id, token],
  };
}

function guardInsertCompletedTxn(db, guardSpec, opts) {
  return prep(
    db,
    "INSERT INTO transactions (account_id, description, category, amount_cents, status, " +
      "occurred_at, reference, counterparty, created_by, created_at) " +
      "SELECT ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ? WHERE " + guardSpec.sql,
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
      ...guardSpec.params,
    ],
  );
}

async function ensureWallet(db, userId, now = isoNow()) {
  await run(
    db,
    "INSERT OR IGNORE INTO investment_wallets (user_id, balance_cents, created_at, updated_at) VALUES (?, 0, ?, ?)",
    [userId, now, now],
  );
  return await first(db, "SELECT * FROM investment_wallets WHERE user_id = ?", [userId]);
}

async function fetchFundingDetails(db) {
  let row = await first(db, "SELECT * FROM investment_funding_details WHERE id = 1");
  if (!row) {
    const now = isoNow();
    await run(
      db,
      "INSERT OR IGNORE INTO investment_funding_details (id, bank_name, account_holder, " +
        "account_number, routing_number, swift_code, instructions, updated_at, updated_by) " +
        "VALUES (1, ?, ?, ?, ?, ?, ?, ?, NULL)",
      [
        DEFAULT_FUNDING_DETAILS.bank_name,
        DEFAULT_FUNDING_DETAILS.account_holder,
        DEFAULT_FUNDING_DETAILS.account_number,
        DEFAULT_FUNDING_DETAILS.routing_number,
        DEFAULT_FUNDING_DETAILS.swift_code,
        DEFAULT_FUNDING_DETAILS.instructions,
        now,
      ],
    );
    row = await first(db, "SELECT * FROM investment_funding_details WHERE id = 1");
  }
  return row;
}

async function fetchCustomerTransfer(db, transferId) {
  return await first(
    db,
    "SELECT t.*, a.name AS account_name, a.last4 AS account_last4, tx.reference AS transfer_reference " +
      "FROM investment_transfers t LEFT JOIN accounts a ON a.id = t.account_id " +
      "LEFT JOIN transactions tx ON tx.id = t.transaction_id WHERE t.id = ?",
    [transferId],
  );
}

async function fetchAdminTransfer(db, transferId) {
  return await first(
    db,
    "SELECT t.*, u.name AS owner_name, u.email AS owner_email, a.name AS account_name, " +
      "a.last4 AS account_last4, tx.reference AS transfer_reference " +
      "FROM investment_transfers t JOIN users u ON u.id = t.user_id " +
      "LEFT JOIN accounts a ON a.id = t.account_id " +
      "LEFT JOIN transactions tx ON tx.id = t.transaction_id WHERE t.id = ?",
    [transferId],
  );
}

async function fetchInvestment(db, investmentId) {
  return await first(db, "SELECT * FROM investments WHERE id = ?", [investmentId]);
}

async function fetchAdminInvestment(db, investmentId) {
  return await first(
    db,
    "SELECT i.*, u.name AS owner_name, u.email AS owner_email " +
      "FROM investments i JOIN users u ON u.id = i.user_id WHERE i.id = ?",
    [investmentId],
  );
}

// ------------------------------------------------------------- customer API

export async function customerInvestmentFundingSession(ctx) {
  const user = await ctx.requireUser("customer");
  if (user.must_change_password) {
    throw new ApiError(403, "Change your temporary password before moving money.");
  }
  const data = await ctx.readJson();
  const refresh = data.refresh === true;
  const db = ctx.db;
  const now = isoNow();
  const expiresAt = iso(new Date(Date.parse(now) + FUNDING_SESSION_MS));
  await run(
    db,
    "UPDATE investment_funding_sessions SET status = 'expired' " +
      "WHERE user_id = ? AND status = 'active' AND expires_at <= ?",
    [user.id, now],
  );
  let row = null;
  let created = false;
  if (!refresh) {
    row = await first(
      db,
      "SELECT * FROM investment_funding_sessions WHERE user_id = ? AND status = 'active' " +
        "AND expires_at > ? ORDER BY id DESC LIMIT 1",
      [user.id, now],
    );
  } else {
    await run(
      db,
      "UPDATE investment_funding_sessions SET status = 'expired' " +
        "WHERE user_id = ? AND status = 'active'",
      [user.id],
    );
  }
  if (!row) {
    let reference = newReference();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const clash = await first(db, "SELECT id FROM investment_funding_sessions WHERE reference = ?", [reference]);
      if (!clash) break;
      reference = newReference();
    }
    const id = await insertId(
      db,
      "INSERT INTO investment_funding_sessions (user_id, reference, status, expires_at, created_at) " +
        "VALUES (?, ?, 'active', ?, ?)",
      [user.id, reference, expiresAt, now],
    );
    row = await first(db, "SELECT * FROM investment_funding_sessions WHERE id = ?", [id]);
    created = true;
  }
  const details = await fetchFundingDetails(db);
  return ctx.json(created ? 201 : 200, {
    session: fundingSessionJson(row),
    details: fundingDetailsJson(details),
    serverNow: now,
  });
}

export async function customerInvestmentFundingSessionCancel(ctx) {
  const user = await ctx.requireUser("customer");
  if (user.must_change_password) {
    throw new ApiError(403, "Change your temporary password before moving money.");
  }
  const data = await ctx.readJson();
  const db = ctx.db;
  const now = isoNow();
  if (data.sessionId !== undefined && data.sessionId !== null && data.sessionId !== "") {
    const sessionId = cleanInt(data.sessionId, "Funding reference", 1);
    const session = await first(
      db,
      "SELECT * FROM investment_funding_sessions WHERE id = ? AND user_id = ?",
      [sessionId, user.id],
    );
    if (!session) throw new ApiError(404, "Funding reference not found. Open Add funds to get a new one.");
    if (session.status === "used") {
      throw new ApiError(400, "This funding reference has already been used.");
    }
    if (session.status === "active") {
      await run(
        db,
        "UPDATE investment_funding_sessions SET status = 'expired' " +
          "WHERE id = ? AND user_id = ? AND status = 'active'",
        [sessionId, user.id],
      );
      await audit(
        db, user.id, "cancelled investment funding reference", "investment_funding_session", sessionId,
        session.reference,
      );
    }
    const fresh = await first(db, "SELECT * FROM investment_funding_sessions WHERE id = ?", [sessionId]);
    return ctx.json(200, { ok: true, session: fundingSessionJson(fresh), serverNow: now });
  }
  await run(
    db,
    "UPDATE investment_funding_sessions SET status = 'expired' " +
      "WHERE user_id = ? AND status = 'active'",
    [user.id],
  );
  const latest = await first(
    db,
    "SELECT * FROM investment_funding_sessions WHERE user_id = ? ORDER BY id DESC LIMIT 1",
    [user.id],
  );
  return ctx.json(200, {
    ok: true,
    session: latest ? fundingSessionJson(latest) : null,
    serverNow: now,
  });
}

export async function customerInvestmentFund(ctx) {
  const user = await ctx.requireUser("customer");
  if (user.must_change_password) {
    throw new ApiError(403, "Change your temporary password before moving money.");
  }
  const data = await ctx.readJson();
  const amount = cleanInt(data.amountCents, "Amount", 1000, 100_000_000);
  const db = ctx.db;
  const now = isoNow();
  let session = null;
  if (data.sessionId !== undefined && data.sessionId !== null && data.sessionId !== "") {
    const sessionId = cleanInt(data.sessionId, "Funding reference", 1);
    session = await first(
      db,
      "SELECT * FROM investment_funding_sessions WHERE id = ? AND user_id = ?",
      [sessionId, user.id],
    );
  } else {
    const reference = cleanText(data.reference, "Funding reference", 40, true);
    session = await first(
      db,
      "SELECT * FROM investment_funding_sessions WHERE reference = ? AND user_id = ?",
      [reference, user.id],
    );
  }
  if (!session) throw new ApiError(404, "Funding reference not found. Open Add funds to get a new one.");
  if (session.status === "used") {
    throw new ApiError(400, "This funding reference has already been used. Refresh Add funds for a new one.");
  }
  if (session.status === "expired" || Date.parse(session.expires_at) <= Date.parse(now)) {
    if (session.status === "active") {
      await run(
        db,
        "UPDATE investment_funding_sessions SET status = 'expired' WHERE id = ? AND status = 'active'",
        [session.id],
      );
    }
    throw new ApiError(400, "This funding reference has expired. Refresh Add funds to get a new one.");
  }
  if (session.status !== "active") {
    throw new ApiError(400, "This funding reference is no longer active. Refresh Add funds for a new one.");
  }
  const senderName = cleanText(data.senderName, "Sender name", 80, true);
  const senderBank = cleanText(data.senderBank, "Sender bank", 80, true);
  await checkPin(ctx, user, data);
  await ensureWallet(db, user.id, now);
  const batch = [
    prep(
      db,
      "UPDATE investment_funding_sessions SET status = 'used', used_at = ? " +
        "WHERE id = ? AND user_id = ? AND status = 'active' AND expires_at > ?",
      [now, session.id, user.id, now],
    ),
    prep(
      db,
      "INSERT INTO investment_transfers (user_id, account_id, direction, amount_cents, status, " +
        "transaction_id, funding_session_id, sender_name, sender_bank, reference, created_at) " +
        "SELECT ?, NULL, 'deposit', ?, 'pending', NULL, ?, ?, ?, ?, ? " +
        "WHERE EXISTS (SELECT 1 FROM investment_funding_sessions WHERE id = ? AND user_id = ? " +
        "AND status = 'used' AND used_at = ?)",
      [
        user.id, amount, session.id, senderName, senderBank, session.reference, now,
        session.id, user.id, now,
      ],
    ),
  ];
  const results = await db.batch(batch);
  if (changed(results[0]) === 0) {
    throw new ApiError(400, "This funding reference has expired or was already used. Refresh Add funds for a new one.");
  }
  const transferRow = await first(
    db,
    "SELECT * FROM investment_transfers WHERE funding_session_id = ?",
    [session.id],
  );
  if (!transferRow) throw new ApiError(500, "The add funds request could not be created.");
  const transferId = transferRow.id;
  await notify(
    db, user.id, "Wallet add funds pending",
    `Your bank transfer of ${amount2(amount)} from ${senderBank} is pending. The amount will be added to your investment wallet once processing is complete.`,
    "investment",
  );
  await audit(
    db, user.id, "submitted investment wallet deposit", "investment_transfer", transferId,
    `${amount2(amount)} · Manual bank transfer · ${session.reference}`,
  );
  return ctx.json(201, {
    transfer: walletTransferJson(await fetchCustomerTransfer(db, transferId)),
    wallet: await investmentWalletSummary(db, user.id),
  });
}

export async function customerInvestmentWithdraw(ctx) {
  const user = await ctx.requireUser("customer");
  if (user.must_change_password) {
    throw new ApiError(403, "Change your temporary password before moving money.");
  }
  const data = await ctx.readJson();
  const accountId = cleanInt(data.accountId, "Account", 1);
  const amount = cleanInt(data.amountCents, "Amount", 1000, 100_000_000);
  const db = ctx.db;
  const account = await first(db, "SELECT * FROM accounts WHERE id = ? AND user_id = ?", [accountId, user.id]);
  if (!account) throw new ApiError(404, "Account not found.");
  if (account.status !== "active" || account.type === "card") {
    throw new ApiError(400, "Choose an active checking or savings account.");
  }
  await checkPin(ctx, user, data);
  const summary = await investmentWalletSummary(db, user.id);
  if (summary.availableCents < amount) {
    throw new ApiError(400, "That is more than your available investment wallet balance.");
  }
  const now = isoNow();
  await ensureWallet(db, user.id, now);
  const transferId = await insertId(
    db,
    "INSERT INTO investment_transfers (user_id, account_id, direction, amount_cents, " +
      "status, transaction_id, created_at) VALUES (?, ?, 'withdraw', ?, 'pending', NULL, ?)",
    [user.id, account.id, amount, now],
  );
  await notify(
    db, user.id, "Wallet withdrawal pending",
    `${amount2(amount)} from your investment wallet is pending. It will be added to ${account.name} once processing is complete.`,
    "investment",
  );
  await audit(
    db, user.id, "submitted investment wallet withdrawal", "investment_transfer", transferId,
    `${amount2(amount)} · ${account.name}`,
  );
  return ctx.json(201, {
    transfer: walletTransferJson(await fetchCustomerTransfer(db, transferId)),
    wallet: await investmentWalletSummary(db, user.id),
  });
}

export async function customerInvestmentTransferCancel(ctx, transferId) {
  const user = await ctx.requireUser("customer");
  const db = ctx.db;
  const row = await first(
    db,
    "SELECT * FROM investment_transfers WHERE id = ? AND user_id = ?",
    [transferId, user.id],
  );
  if (!row) throw new ApiError(404, "Wallet request not found.");
  if (row.status !== "pending") throw new ApiError(400, "This wallet request can no longer be cancelled.");
  const now = isoNow();
  const token = newDecisionToken();
  const g = guard("investment_transfers", transferId, token);
  const batch = [
    prep(
      db,
      "UPDATE investment_transfers SET status = 'cancelled', decided_at = ?, decision_token = ? " +
        "WHERE id = ? AND user_id = ? AND status = 'pending'",
      [now, token, transferId, user.id],
    ),
  ];
  if (row.direction === "deposit" && row.transaction_id) {
    batch.push(
      prep(
        db,
        `DELETE FROM transactions WHERE id = ? AND status = 'pending' AND ${g.sql}`,
        [row.transaction_id, ...g.params],
      ),
    );
  }
  batch.push(
    prepNotify(
      db, user.id, "Wallet request cancelled",
      `Your ${row.direction === "deposit" ? "add funds" : "withdrawal"} request for ${amount2(row.amount_cents)} was cancelled.`,
      "investment", now,
    ),
  );
  batch.push(
    prepAudit(
      db, user.id, "cancelled investment wallet request", "investment_transfer", transferId,
      `${row.direction} · ${amount2(row.amount_cents)}`, now,
    ),
  );
  const results = await db.batch(batch);
  if (changed(results[0]) === 0) {
    const fresh = await first(db, "SELECT status FROM investment_transfers WHERE id = ?", [transferId]);
    if (!fresh) throw new ApiError(404, "Wallet request not found.");
    throw new ApiError(400, "This wallet request can no longer be cancelled.");
  }
  return ctx.json(200, {
    ok: true,
    transfer: walletTransferJson(await fetchCustomerTransfer(db, transferId)),
    wallet: await investmentWalletSummary(db, user.id),
  });
}

export async function customerInvestmentCreate(ctx) {
  const user = await ctx.requireUser("customer");
  if (user.must_change_password) {
    throw new ApiError(403, "Change your temporary password before moving money.");
  }
  const data = await ctx.readJson();
  const planId = cleanInt(data.planId, "Plan", 1);
  const db = ctx.db;
  const plan = await first(db, "SELECT * FROM investment_plans WHERE id = ?", [planId]);
  if (!plan) throw new ApiError(404, "Investment plan not found.");
  if (!plan.enabled) throw new ApiError(400, "This investment plan is not available right now.");
  await checkPin(ctx, user, data);
  const summary = await investmentWalletSummary(db, user.id);
  if (summary.availableCents < plan.invest_cents) {
    throw new ApiError(
      400,
      "That is more than your available investment wallet balance. Add funds to your investment wallet first.",
    );
  }
  const now = isoNow();
  await ensureWallet(db, user.id, now);
  const investmentId = await insertId(
    db,
    "INSERT INTO investments (user_id, plan_id, plan_name, invest_cents, payout_cents, " +
      "term_days, status, reference, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
    [
      user.id, plan.id, plan.name, plan.invest_cents, plan.payout_cents,
      plan.term_days, newReference(), now,
    ],
  );
  await notify(
    db, user.id, "Investment request pending",
    `Your ${plan.name} investment of ${amount2(plan.invest_cents)} is pending. It will start once processing is complete.`,
    "investment",
  );
  await audit(
    db, user.id, "submitted investment", "investment", investmentId,
    `${plan.name} · ${amount2(plan.invest_cents)}`,
  );
  return ctx.json(201, {
    investment: investmentJson(await fetchInvestment(db, investmentId)),
    wallet: await investmentWalletSummary(db, user.id),
  });
}

export async function customerInvestmentCancel(ctx, investmentId) {
  const user = await ctx.requireUser("customer");
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM investments WHERE id = ? AND user_id = ?", [investmentId, user.id]);
  if (!row) throw new ApiError(404, "Investment not found.");
  if (row.status !== "pending") throw new ApiError(400, "This investment can no longer be cancelled.");
  const now = isoNow();
  const token = newDecisionToken();
  const batch = [
    prep(
      db,
      "UPDATE investments SET status = 'cancelled', decided_at = ?, decision_token = ? " +
        "WHERE id = ? AND user_id = ? AND status = 'pending'",
      [now, token, investmentId, user.id],
    ),
    prepNotify(
      db, user.id, "Investment request cancelled",
      `Your ${row.plan_name} investment of ${amount2(row.invest_cents)} was cancelled. Your investment wallet balance is unchanged.`,
      "investment", now,
    ),
    prepAudit(
      db, user.id, "cancelled investment request", "investment", investmentId,
      `${row.plan_name} · ${amount2(row.invest_cents)}`, now,
    ),
  ];
  const results = await db.batch(batch);
  if (changed(results[0]) === 0) {
    const fresh = await first(db, "SELECT status FROM investments WHERE id = ?", [investmentId]);
    if (!fresh) throw new ApiError(404, "Investment not found.");
    throw new ApiError(400, "This investment can no longer be cancelled.");
  }
  return ctx.json(200, {
    ok: true,
    investment: investmentJson(await fetchInvestment(db, investmentId)),
    wallet: await investmentWalletSummary(db, user.id),
  });
}

// ---------------------------------------------------------------- admin API

function cleanPlanInput(data, existing = null) {
  const name = cleanText("name" in data ? data.name : existing && existing.name, "Plan name", 60, true);
  const tagline = cleanText("tagline" in data ? data.tagline : existing && existing.tagline || "", "Tagline", 160);
  const investCents = cleanInt(
    "investCents" in data ? data.investCents : existing && existing.invest_cents,
    "Investment amount", 100, 100_000_000,
  );
  const payoutCents = cleanInt(
    "payoutCents" in data ? data.payoutCents : existing && existing.payout_cents,
    "Payout amount", investCents, 1_000_000_000,
  );
  const termDays = cleanInt(
    "termDays" in data ? data.termDays : existing && existing.term_days,
    "Term days", 1, 1825,
  );
  const accentRaw = cleanText(
    "accent" in data ? data.accent : existing ? existing.accent : "emerald",
    "Accent", 20,
  ).toLowerCase();
  if (!PLAN_ACCENTS.includes(accentRaw)) throw new ApiError(400, "Choose a supported accent color.");
  const accent = accentRaw;
  const iconRaw = cleanText(
    "icon" in data ? data.icon : existing ? existing.icon : "trend",
    "Icon", 20,
  ).toLowerCase();
  if (!PLAN_ICONS.includes(iconRaw)) throw new ApiError(400, "Choose a supported plan icon.");
  const icon = iconRaw;
  const enabledRaw = "enabled" in data ? data.enabled : existing ? Boolean(existing.enabled) : true;
  if (typeof enabledRaw !== "boolean") throw new ApiError(400, "Enabled must be true or false.");
  const sortOrder = cleanInt(
    "sortOrder" in data ? data.sortOrder : existing ? existing.sort_order : 100,
    "Sort order", 0, 100000,
  );
  return { name, tagline, investCents, payoutCents, termDays, accent, icon, enabled: enabledRaw, sortOrder };
}

export async function adminInvestmentPlans(ctx) {
  await ctx.requireUser("admin");
  const rows = await all(ctx.db, "SELECT * FROM investment_plans ORDER BY sort_order, id");
  return ctx.json(200, { plans: rows.map(investmentPlanJson) });
}

export async function adminInvestmentPlanCreate(ctx) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const input = cleanPlanInput(data);
  const db = ctx.db;
  const duplicate = await first(
    db,
    "SELECT id FROM investment_plans WHERE name = ? COLLATE NOCASE",
    [input.name],
  );
  if (duplicate) throw new ApiError(409, "A plan with that name already exists.");
  const now = isoNow();
  let planId;
  try {
    planId = await insertId(
      db,
      "INSERT INTO investment_plans (name, tagline, invest_cents, payout_cents, term_days, " +
        "accent, icon, enabled, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        input.name, input.tagline, input.investCents, input.payoutCents, input.termDays,
        input.accent, input.icon, Number(input.enabled), input.sortOrder, now, now,
      ],
    );
  } catch (err) {
    if (/UNIQUE/i.test(String((err && err.message) || err))) {
      throw new ApiError(409, "A plan with that name already exists.");
    }
    throw err;
  }
  await audit(
    db, admin.id, "created investment plan", "investment_plan", planId,
    `${input.name} · ${amount2(input.investCents)} → ${amount2(input.payoutCents)} · ${input.termDays} days`,
  );
  const row = await first(db, "SELECT * FROM investment_plans WHERE id = ?", [planId]);
  return ctx.json(201, { plan: investmentPlanJson(row) });
}

export async function adminInvestmentPlanUpdate(ctx, planId) {
  const admin = await ctx.requireUser("admin");
  const db = ctx.db;
  const existing = await first(db, "SELECT * FROM investment_plans WHERE id = ?", [planId]);
  if (!existing) throw new ApiError(404, "Investment plan not found.");
  const data = await ctx.readJson();
  const input = cleanPlanInput(data, existing);
  const duplicate = await first(
    db,
    "SELECT id FROM investment_plans WHERE name = ? COLLATE NOCASE AND id != ?",
    [input.name, planId],
  );
  if (duplicate) throw new ApiError(409, "A plan with that name already exists.");
  const now = isoNow();
  try {
    await run(
      db,
      "UPDATE investment_plans SET name = ?, tagline = ?, invest_cents = ?, payout_cents = ?, " +
        "term_days = ?, accent = ?, icon = ?, enabled = ?, sort_order = ?, updated_at = ? WHERE id = ?",
      [
        input.name, input.tagline, input.investCents, input.payoutCents, input.termDays,
        input.accent, input.icon, Number(input.enabled), input.sortOrder, now, planId,
      ],
    );
  } catch (err) {
    if (/UNIQUE/i.test(String((err && err.message) || err))) {
      throw new ApiError(409, "A plan with that name already exists.");
    }
    throw err;
  }
  await audit(
    db, admin.id, "updated investment plan", "investment_plan", planId,
    `${input.name} · ${amount2(input.investCents)} → ${amount2(input.payoutCents)} · ${input.termDays} days · ${input.enabled ? "enabled" : "disabled"}`,
  );
  const row = await first(db, "SELECT * FROM investment_plans WHERE id = ?", [planId]);
  return ctx.json(200, { plan: investmentPlanJson(row) });
}

export async function adminInvestmentPlanDelete(ctx, planId) {
  const admin = await ctx.requireUser("admin");
  const db = ctx.db;
  const existing = await first(db, "SELECT * FROM investment_plans WHERE id = ?", [planId]);
  if (!existing) throw new ApiError(404, "Investment plan not found.");
  const now = isoNow();
  const batch = [
    prep(db, "UPDATE investments SET plan_id = NULL WHERE plan_id = ?", [planId]),
    prep(db, "DELETE FROM investment_plans WHERE id = ?", [planId]),
    prepAudit(
      db, admin.id, "deleted investment plan", "investment_plan", planId,
      `${existing.name} · ${amount2(existing.invest_cents)} → ${amount2(existing.payout_cents)} · ${existing.term_days} days`, now,
    ),
  ];
  const results = await db.batch(batch);
  if (changed(results[1]) === 0) throw new ApiError(404, "Investment plan not found.");
  return ctx.json(200, { ok: true });
}

export async function adminInvestmentTransfers(ctx) {
  await ctx.requireUser("admin");
  const rows = await all(
    ctx.db,
    "SELECT t.*, u.name AS owner_name, u.email AS owner_email, a.name AS account_name, " +
      "a.last4 AS account_last4, tx.reference AS transfer_reference " +
      "FROM investment_transfers t JOIN users u ON u.id = t.user_id " +
      "LEFT JOIN accounts a ON a.id = t.account_id " +
      "LEFT JOIN transactions tx ON tx.id = t.transaction_id " +
      "ORDER BY CASE t.status WHEN 'pending' THEN 0 ELSE 1 END, t.created_at DESC, t.id DESC LIMIT 300",
  );
  return ctx.json(200, { transfers: rows.map(walletTransferJson) });
}

export async function adminInvestmentTransferDecide(ctx, transferId) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const action = data.action;
  if (action !== "approve" && action !== "decline") throw new ApiError(400, "Choose approve or decline.");
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM investment_transfers WHERE id = ?", [transferId]);
  if (!row) throw new ApiError(404, "Wallet request not found.");
  if (row.status !== "pending") throw new ApiError(400, "This wallet request has already been decided.");
  const isDeposit = row.direction === "deposit";
  const isManualDeposit = isDeposit && (row.account_id === null || row.account_id === undefined);

  if (action === "decline") {
    const now = isoNow();
    const token = newDecisionToken();
    const g = guard("investment_transfers", transferId, token);
    const batch = [
      prep(
        db,
        "UPDATE investment_transfers SET status = 'declined', decided_at = ?, decided_by = ?, " +
          "decision_token = ? WHERE id = ? AND status = 'pending'",
        [now, admin.id, token, transferId],
      ),
    ];
    if (isDeposit && row.transaction_id) {
      batch.push(
        prep(
          db,
          `DELETE FROM transactions WHERE id = ? AND status = 'pending' AND ${g.sql}`,
          [row.transaction_id, ...g.params],
        ),
      );
    }
    const declinedBody = isDeposit
      ? (isManualDeposit
        ? `Your add funds request for ${amount2(row.amount_cents)} could not be completed. Your balances are unchanged.`
        : `Your add funds request for ${amount2(row.amount_cents)} could not be completed. No money left your account.`)
      : `Your withdrawal of ${amount2(row.amount_cents)} from your investment wallet could not be completed. Your wallet balance is unchanged.`;
    batch.push(
      prepNotify(
        db, row.user_id,
        isDeposit ? "Wallet add funds not completed" : "Wallet withdrawal not completed",
        declinedBody,
        "investment", now,
      ),
      prepAudit(
        db, admin.id,
        isDeposit ? "declined investment wallet deposit" : "declined investment wallet withdrawal",
        "investment_transfer", transferId,
        `${amount2(row.amount_cents)} · ${row.direction}${isManualDeposit ? ` · ${row.reference || "manual"}` : ""}`, now,
      ),
    );
    const results = await db.batch(batch);
    if (changed(results[0]) === 0) {
      const fresh = await first(db, "SELECT status FROM investment_transfers WHERE id = ?", [transferId]);
      if (!fresh) throw new ApiError(404, "Wallet request not found.");
      throw new ApiError(400, "This wallet request has already been decided.");
    }
    return ctx.json(200, { transfer: walletTransferJson(await fetchAdminTransfer(db, transferId)) });
  }

  let account = null;
  if (!isManualDeposit) {
    account = await first(db, "SELECT * FROM accounts WHERE id = ?", [row.account_id]);
    if (!account) throw new ApiError(404, "Account not found.");
    if (account.status !== "active" || account.type === "card") {
      throw new ApiError(400, "The account is not available for this wallet request.");
    }
    if (isDeposit && account.balance_cents < row.amount_cents) {
      throw new ApiError(400, "The account does not have enough money for this wallet request.");
    }
    if (!isDeposit) {
      const wallet = await first(db, "SELECT * FROM investment_wallets WHERE user_id = ?", [row.user_id]);
      const holdsRow = await first(
        db,
        "SELECT (SELECT COALESCE(SUM(amount_cents), 0) FROM investment_transfers " +
          "WHERE user_id = ? AND status = 'pending' AND direction = 'withdraw' AND id != ?) + " +
          "(SELECT COALESCE(SUM(invest_cents), 0) FROM investments WHERE user_id = ? AND status = 'pending') AS held",
        [row.user_id, transferId, row.user_id],
      );
      const held = Number((holdsRow && holdsRow.held) || 0);
      if (!wallet || Number(wallet.balance_cents) < row.amount_cents + held) {
        throw new ApiError(400, "The investment wallet does not have enough available money for this withdrawal.");
      }
    }
  }
  const now = isoNow();
  await ensureWallet(db, row.user_id, now);
  const token = newDecisionToken();
  const g = guard("investment_transfers", transferId, token);
  let claimSql;
  if (isManualDeposit) {
    claimSql =
      "UPDATE investment_transfers SET status = 'completed', decided_at = ?, decided_by = ?, " +
      "decision_token = ? WHERE id = ? AND status = 'pending'";
  } else {
    claimSql =
      "UPDATE investment_transfers SET status = 'completed', decided_at = ?, decided_by = ?, " +
      "decision_token = ? WHERE id = ? AND status = 'pending' AND EXISTS (SELECT 1 FROM accounts " +
      "WHERE id = investment_transfers.account_id AND status = 'active' AND type != 'card'";
    if (isDeposit) claimSql += " AND balance_cents >= investment_transfers.amount_cents)";
    else claimSql += ") AND EXISTS (SELECT 1 FROM investment_wallets w WHERE w.user_id = investment_transfers.user_id AND w.balance_cents >= investment_transfers.amount_cents)";
  }
  const batch = [prep(db, claimSql, [now, admin.id, token, transferId])];
  if (isManualDeposit) {
    batch.push(
      prep(
        db,
        `UPDATE investment_wallets SET balance_cents = balance_cents + ?, updated_at = ? ` +
          `WHERE user_id = ? AND ${g.sql}`,
        [row.amount_cents, now, row.user_id, ...g.params],
      ),
      prepNotify(
        db, row.user_id, "Investment wallet funded",
        `${amount2(row.amount_cents)} from your bank transfer${row.sender_name ? ` (${row.sender_name})` : ""} is now in your investment wallet.`,
        "investment", now,
      ),
      prepAudit(
        db, admin.id, "completed investment wallet deposit", "investment_transfer", transferId,
        `${amount2(row.amount_cents)} · Manual bank transfer${row.reference ? ` · ${row.reference}` : ""}`, now,
      ),
    );
  } else if (isDeposit) {
    const description = "Investment wallet · Add funds";
    batch.push(
      prep(
        db,
        `UPDATE accounts SET balance_cents = balance_cents - ?, updated_at = ? WHERE id = ? AND ${g.sql}`,
        [row.amount_cents, now, account.id, ...g.params],
      ),
      prep(
        db,
        `UPDATE transactions SET status = 'completed' WHERE id = ? AND status = 'pending' AND ${g.sql}`,
        [row.transaction_id ?? null, ...g.params],
      ),
      prep(
        db,
        "INSERT INTO transactions (account_id, description, category, amount_cents, status, " +
          "occurred_at, reference, counterparty, created_by, created_at) " +
          "SELECT ?, ?, 'Investments', ?, 'completed', ?, ?, 'Investment wallet', ?, ? " +
          `WHERE ${g.sql} AND NOT EXISTS (SELECT 1 FROM transactions WHERE id = ?)`,
        [
          account.id, description, -row.amount_cents, now, newReference(), admin.id, now,
          ...g.params, row.transaction_id ?? null,
        ],
      ),
      prep(
        db,
        `UPDATE investment_wallets SET balance_cents = balance_cents + ?, updated_at = ? WHERE user_id = ? AND ${g.sql}`,
        [row.amount_cents, now, row.user_id, ...g.params],
      ),
      prepNotify(
        db, row.user_id, "Investment wallet funded",
        `${amount2(row.amount_cents)} from ${account.name} is now in your investment wallet.`,
        "investment", now,
      ),
      prepAudit(
        db, admin.id, "completed investment wallet deposit", "investment_transfer", transferId,
        `${amount2(row.amount_cents)} · ${account.name}`, now,
      ),
    );
  } else {
    batch.push(
      prep(
        db,
        `UPDATE investment_wallets SET balance_cents = balance_cents - ?, updated_at = ? ` +
          `WHERE user_id = ? AND balance_cents >= ? AND ${g.sql}`,
        [row.amount_cents, now, row.user_id, row.amount_cents, ...g.params],
      ),
      prep(
        db,
        `UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ? AND ${g.sql}`,
        [row.amount_cents, now, account.id, ...g.params],
      ),
      guardInsertCompletedTxn(db, g, {
        accountId: account.id,
        description: "Investment wallet withdrawal",
        category: "Investments",
        amountCents: row.amount_cents,
        counterparty: "Investment wallet",
        createdBy: admin.id,
        now,
      }),
      prepNotify(
        db, row.user_id, "Investment wallet withdrawal cleared",
        `${amount2(row.amount_cents)} from your investment wallet is now in ${account.name}.`,
        "investment", now,
      ),
      prepAudit(
        db, admin.id, "completed investment wallet withdrawal", "investment_transfer", transferId,
        `${amount2(row.amount_cents)} · ${account.name}`, now,
      ),
    );
  }
  const results = await db.batch(batch);
  if (changed(results[0]) === 0) {
    const fresh = await first(db, "SELECT * FROM investment_transfers WHERE id = ?", [transferId]);
    if (!fresh) throw new ApiError(404, "Wallet request not found.");
    if (fresh.status !== "pending") throw new ApiError(400, "This wallet request has already been decided.");
    if (isManualDeposit) throw new ApiError(400, "The wallet request could not be completed.");
    const acc = await first(db, "SELECT * FROM accounts WHERE id = ?", [fresh.account_id]);
    if (!acc) throw new ApiError(404, "Account not found.");
    if (acc.status !== "active" || acc.type === "card") {
      throw new ApiError(400, "The account is not available for this wallet request.");
    }
    if (fresh.direction === "deposit") {
      throw new ApiError(400, "The account does not have enough money for this wallet request.");
    }
    throw new ApiError(400, "The investment wallet does not have enough available money for this withdrawal.");
  }
  return ctx.json(200, { transfer: walletTransferJson(await fetchAdminTransfer(db, transferId)) });
}

export async function adminInvestmentFundingDetails(ctx) {
  await ctx.requireUser("admin");
  const row = await fetchFundingDetails(ctx.db);
  return ctx.json(200, { details: adminFundingDetailsJson(row) });
}

export async function adminInvestmentFundingDetailsUpdate(ctx) {
  const admin = await ctx.requireUser("admin");
  const db = ctx.db;
  const existing = await fetchFundingDetails(db);
  const data = await ctx.readJson();
  const bankName = cleanText("bankName" in data ? data.bankName : existing.bank_name, "Bank name", 80, true);
  const accountHolder = cleanText(
    "accountHolder" in data ? data.accountHolder : existing.account_holder,
    "Account holder", 100, true,
  );
  const accountNumber = cleanText(
    "accountNumber" in data ? data.accountNumber : existing.account_number,
    "Account number", 40, true,
  );
  const routingNumber = cleanText(
    "routingNumber" in data ? data.routingNumber : existing.routing_number,
    "Routing number", 40, true,
  );
  const swiftCode = cleanText("swiftCode" in data ? data.swiftCode : existing.swift_code, "SWIFT code", 24);
  const instructions = cleanText(
    "instructions" in data ? data.instructions : existing.instructions,
    "Instructions", 800,
  );
  const now = isoNow();
  await run(
    db,
    "INSERT INTO investment_funding_details (id, bank_name, account_holder, account_number, " +
      "routing_number, swift_code, instructions, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET bank_name = excluded.bank_name, account_holder = excluded.account_holder, " +
      "account_number = excluded.account_number, routing_number = excluded.routing_number, " +
      "swift_code = excluded.swift_code, instructions = excluded.instructions, " +
      "updated_at = excluded.updated_at, updated_by = excluded.updated_by",
    [bankName, accountHolder, accountNumber, routingNumber, swiftCode, instructions, now, admin.id],
  );
  await audit(
    db, admin.id, "updated investment funding details", "investment_funding_details", 1,
    `${bankName} · ${accountHolder} · ••${accountNumber.slice(-4)}`,
  );
  const row = await fetchFundingDetails(db);
  return ctx.json(200, { details: adminFundingDetailsJson(row) });
}

export async function adminInvestments(ctx) {
  await ctx.requireUser("admin");
  const rows = await all(
    ctx.db,
    "SELECT i.*, u.name AS owner_name, u.email AS owner_email " +
      "FROM investments i JOIN users u ON u.id = i.user_id " +
      "ORDER BY CASE i.status WHEN 'pending' THEN 0 WHEN 'active' THEN 1 WHEN 'matured' THEN 2 ELSE 3 END, " +
      "i.created_at DESC, i.id DESC LIMIT 300",
  );
  return ctx.json(200, { investments: rows.map(investmentJson) });
}

export async function adminInvestmentDecide(ctx, investmentId) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const action = data.action;
  if (action !== "approve" && action !== "decline") throw new ApiError(400, "Choose approve or decline.");
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM investments WHERE id = ?", [investmentId]);
  if (!row) throw new ApiError(404, "Investment not found.");
  if (row.status !== "pending") throw new ApiError(400, "This investment has already been decided.");

  if (action === "decline") {
    const now = isoNow();
    const token = newDecisionToken();
    const batch = [
      prep(
        db,
        "UPDATE investments SET status = 'declined', decided_at = ?, decided_by = ?, decision_token = ? " +
          "WHERE id = ? AND status = 'pending'",
        [now, admin.id, token, investmentId],
      ),
      prepNotify(
        db, row.user_id, "Investment request not completed",
        `Your ${row.plan_name} investment of ${amount2(row.invest_cents)} could not be completed. Your investment wallet balance is unchanged.`,
        "investment", now,
      ),
      prepAudit(
        db, admin.id, "declined investment", "investment", investmentId,
        `${row.plan_name} · ${amount2(row.invest_cents)}`, now,
      ),
    ];
    const results = await db.batch(batch);
    if (changed(results[0]) === 0) {
      const fresh = await first(db, "SELECT status FROM investments WHERE id = ?", [investmentId]);
      if (!fresh) throw new ApiError(404, "Investment not found.");
      throw new ApiError(400, "This investment has already been decided.");
    }
    return ctx.json(200, { investment: investmentJson(await fetchAdminInvestment(db, investmentId)) });
  }

  const wallet = await first(db, "SELECT * FROM investment_wallets WHERE user_id = ?", [row.user_id]);
  if (!wallet) throw new ApiError(400, "The customer does not have an investment wallet.");
  const holdsRow = await first(
    db,
    "SELECT (SELECT COALESCE(SUM(invest_cents), 0) FROM investments " +
      "WHERE user_id = ? AND status = 'pending' AND id != ?) + " +
      "(SELECT COALESCE(SUM(amount_cents), 0) FROM investment_transfers " +
      "WHERE user_id = ? AND status = 'pending' AND direction = 'withdraw') AS held",
    [row.user_id, investmentId, row.user_id],
  );
  const held = Number((holdsRow && holdsRow.held) || 0);
  if (Number(wallet.balance_cents) < row.invest_cents + held) {
    throw new ApiError(400, "The investment wallet does not have enough available money for this investment.");
  }
  const now = isoNow();
  const maturesAt = iso(new Date(Date.parse(now) + row.term_days * 86400_000));
  const token = newDecisionToken();
  const g = guard("investments", investmentId, token);
  const batch = [
    prep(
      db,
      "UPDATE investments SET status = 'active', started_at = ?, matures_at = ?, decided_at = ?, " +
        "decided_by = ?, decision_token = ? WHERE id = ? AND status = 'pending' AND EXISTS " +
        "(SELECT 1 FROM investment_wallets w WHERE w.user_id = investments.user_id " +
        "AND w.balance_cents >= investments.invest_cents)",
      [now, maturesAt, now, admin.id, token, investmentId],
    ),
    prep(
      db,
      `UPDATE investment_wallets SET balance_cents = balance_cents - ?, updated_at = ? ` +
        `WHERE user_id = ? AND balance_cents >= ? AND ${g.sql}`,
      [row.invest_cents, now, row.user_id, row.invest_cents, ...g.params],
    ),
    prepNotify(
      db, row.user_id, "Investment active",
      `Your ${row.plan_name} investment of ${amount2(row.invest_cents)} is active and matures on ${maturesAt.slice(0, 10)}. Your ${amount2(row.payout_cents)} payout will be added to your investment wallet at maturity.`,
      "investment", now,
    ),
    prepAudit(
      db, admin.id, "activated investment", "investment", investmentId,
      `${row.plan_name} · ${amount2(row.invest_cents)} → ${amount2(row.payout_cents)} · matures ${maturesAt}`,
      now,
    ),
  ];
  const results = await db.batch(batch);
  if (changed(results[0]) === 0) {
    const fresh = await first(db, "SELECT * FROM investments WHERE id = ?", [investmentId]);
    if (!fresh) throw new ApiError(404, "Investment not found.");
    if (fresh.status !== "pending") throw new ApiError(400, "This investment has already been decided.");
    throw new ApiError(400, "The investment wallet does not have enough available money for this investment.");
  }
  return ctx.json(200, { investment: investmentJson(await fetchAdminInvestment(db, investmentId)) });
}

export async function adminInvestmentPayout(ctx, investmentId) {
  const admin = await ctx.requireUser("admin");
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM investments WHERE id = ?", [investmentId]);
  if (!row) throw new ApiError(404, "Investment not found.");
  if (row.status === "matured") {
    throw new ApiError(400, "The payout for this investment has already been released.");
  }
  if (row.status !== "active") throw new ApiError(400, "Only an active investment can release a payout.");
  const now = isoNow();
  if (!row.matures_at || Date.parse(row.matures_at) > Date.parse(now)) {
    throw new ApiError(400, "This investment has not reached maturity yet.");
  }
  await ensureWallet(db, row.user_id, now);
  const token = newDecisionToken();
  const g = guard("investments", investmentId, token);
  const batch = [
    prep(
      db,
      "UPDATE investments SET status = 'matured', matured_at = ?, decided_at = ?, decided_by = ?, " +
        "decision_token = ? WHERE id = ? AND status = 'active' AND matures_at IS NOT NULL AND matures_at <= ?",
      [now, now, admin.id, token, investmentId, now],
    ),
    prep(
      db,
      `UPDATE investment_wallets SET balance_cents = balance_cents + ?, updated_at = ? ` +
        `WHERE user_id = ? AND ${g.sql}`,
      [row.payout_cents, now, row.user_id, ...g.params],
    ),
    prepNotify(
      db, row.user_id, "Investment payout cleared",
      `${amount2(row.payout_cents)} from your ${row.plan_name} investment is now in your investment wallet.`,
      "investment", now,
    ),
    prepAudit(
      db, admin.id, "released investment payout", "investment", investmentId,
      `${row.plan_name} · ${amount2(row.payout_cents)} → investment wallet`, now,
    ),
  ];
  const results = await db.batch(batch);
  if (changed(results[0]) === 0) {
    const fresh = await first(db, "SELECT * FROM investments WHERE id = ?", [investmentId]);
    if (!fresh) throw new ApiError(404, "Investment not found.");
    if (fresh.status === "matured") {
      throw new ApiError(400, "The payout for this investment has already been released.");
    }
    if (fresh.status !== "active") throw new ApiError(400, "Only an active investment can release a payout.");
    throw new ApiError(400, "This investment has not reached maturity yet.");
  }
  return ctx.json(200, { investment: investmentJson(await fetchAdminInvestment(db, investmentId)) });
}
