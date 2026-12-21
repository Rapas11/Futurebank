import {
  ApiError,
  CARD_BRAND_NAMES,
  all,
  amount2,
  audit,
  availableCents,
  beneficiaryJson,
  cardRequestJson,
  cleanCardBrand,
  cleanInt,
  cleanText,
  createMoneyRequest,
  createPendingTransaction,
  first,
  insertId,
  isoNow,
  loanJson,
  notify,
  run,
  wireJson,
} from "./shared.js";
import { checkPin } from "./guards.js";

function digitsOnly(value) {
  return String(value || "").replace(/\D/g, "");
}

function cleanNineDigit(value, label) {
  const digits = digitsOnly(cleanText(value, label, 20, true));
  if (digits.length !== 9) throw new ApiError(400, "Enter a 9-digit routing number.");
  return digits;
}

function cleanAccountNumber(value) {
  const digits = digitsOnly(cleanText(value, "Account number", 30, true));
  if (digits.length < 4 || digits.length > 17) {
    throw new ApiError(400, "Enter an account number between 4 and 17 digits.");
  }
  return digits;
}

export async function customerWireCreate(ctx) {
  const user = await ctx.requireUser("customer");
  if (user.must_change_password) {
    throw new ApiError(403, "Change your temporary password before sending a transfer.");
  }
  const data = await ctx.readJson();
  const accountId = cleanInt(data.accountId, "Account", 1);
  const recipient = cleanText(data.recipientName, "Recipient name", 80, true);
  const bank = cleanText(data.bankName, "Bank name", 80, true);
  const accountType = data.accountType || "checking";
  if (accountType !== "checking" && accountType !== "savings") {
    throw new ApiError(400, "Choose a checking or savings destination.");
  }
  const address = cleanText(data.recipientAddress, "Recipient address", 160);
  const routing = cleanNineDigit(data.routingNumber, "Routing number");
  const number = cleanAccountNumber(data.accountNumber);
  const swift = cleanText(data.swiftCode, "SWIFT or BIC", 20);
  const purpose = cleanText(data.purpose || data.memo, "Purpose", 120);
  const amount = cleanInt(data.amountCents, "Amount", 100, 10_000_000);
  let beneficiaryId = data.beneficiaryId;
  if (beneficiaryId === null || beneficiaryId === undefined || beneficiaryId === "") {
    beneficiaryId = null;
  } else {
    beneficiaryId = cleanInt(beneficiaryId, "Recipient", 1);
  }
  const saveBeneficiary = Boolean(data.saveBeneficiary);

  const db = ctx.db;
  const account = await first(db, "SELECT * FROM accounts WHERE id = ? AND user_id = ?", [accountId, user.id]);
  if (!account) throw new ApiError(404, "Account not found.");
  if (account.status !== "active" || account.type === "card") {
    throw new ApiError(400, "Choose an active checking or savings account.");
  }
  await checkPin(ctx, user, data);
  if ((await availableCents(db, account.id)) < amount) {
    throw new ApiError(400, "That is more than the available balance.");
  }
  if (beneficiaryId !== null) {
    const owned = await first(db, "SELECT 1 AS found FROM wire_beneficiaries WHERE id = ? AND user_id = ?", [
      beneficiaryId, user.id,
    ]);
    if (!owned) throw new ApiError(404, "Recipient not found.");
  } else if (saveBeneficiary) {
    beneficiaryId = await insertId(
      db,
      "INSERT INTO wire_beneficiaries (user_id, name, bank_name, account_type, address, " +
        "routing_number, account_number, account_last4, swift_code, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [user.id, recipient, bank, accountType, address, routing, number, number.slice(-4), swift, isoNow()],
    );
  }
  const now = isoNow();
  const description = `Wire to ${recipient} · ${bank} ••${number.slice(-4)}`;
  const txn = await createPendingTransaction(db, accountId, description, "Transfers", -amount, recipient, user.id, now);
  const wireId = await insertId(
    db,
    "INSERT INTO wire_requests (user_id, account_id, recipient_name, bank_name, " +
      "account_type, recipient_address, routing_number, account_number, account_last4, " +
      "swift_code, amount_cents, memo, purpose, beneficiary_id, transaction_id, status, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
    [
      user.id, accountId, recipient, bank, accountType, address, routing, number,
      number.slice(-4), swift, amount, purpose, purpose, beneficiaryId, txn.id, now,
    ],
  );
  await notify(db, user.id, "Transfer submitted", `${amount2(amount)} to ${recipient} is pending.`, "wire");
  await audit(
    db, user.id, "submitted transfer", "wire", wireId,
    `${recipient} · ${bank} ••${number.slice(-4)} · ${amount2(amount)}`,
  );
  const row = await first(
    db,
    "SELECT w.*, a.name AS account_name, a.last4 AS sender_last4 " +
      "FROM wire_requests w JOIN accounts a ON a.id = w.account_id WHERE w.id = ?",
    [wireId],
  );
  return ctx.json(201, { wire: wireJson(row) });
}

export async function customerWireCancel(ctx, wireId) {
  const user = await ctx.requireUser("customer");
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM wire_requests WHERE id = ? AND user_id = ?", [wireId, user.id]);
  if (!row) throw new ApiError(404, "Wire not found.");
  if (row.status !== "pending") throw new ApiError(400, "This wire can no longer be cancelled.");
  if (row.transaction_id) {
    await run(db, "DELETE FROM transactions WHERE id = ? AND status = 'pending'", [row.transaction_id]);
  }
  await run(db, "UPDATE wire_requests SET status = 'cancelled', decided_at = ? WHERE id = ?", [isoNow(), wireId]);
  await notify(
    db, user.id, "Wire transfer cancelled",
    `Your ${amount2(row.amount_cents)} wire to ${row.recipient_name} was cancelled.`,
    "wire",
  );
  await audit(db, user.id, "cancelled wire", "wire", wireId, row.recipient_name);
  return ctx.json(200, { ok: true });
}

export async function customerBeneficiaries(ctx) {
  const user = await ctx.requireUser("customer");
  const rows = await all(
    ctx.db,
    "SELECT * FROM wire_beneficiaries WHERE user_id = ? ORDER BY name, id",
    [user.id],
  );
  return ctx.json(200, { beneficiaries: rows.map(beneficiaryJson) });
}

export async function customerBeneficiaryCreate(ctx) {
  const user = await ctx.requireUser("customer");
  if (user.must_change_password) {
    throw new ApiError(403, "Choose your own password before saving a recipient.");
  }
  const data = await ctx.readJson();
  const name = cleanText(data.name || data.recipientName, "Recipient name", 80, true);
  const bank = cleanText(data.bankName, "Bank name", 80, true);
  const accountType = data.accountType || "checking";
  if (accountType !== "checking" && accountType !== "savings") {
    throw new ApiError(400, "Choose a checking or savings account.");
  }
  const address = cleanText(data.address || data.recipientAddress, "Recipient address", 160);
  const routing = cleanNineDigit(data.routingNumber, "Routing number");
  const number = cleanAccountNumber(data.accountNumber);
  const swift = cleanText(data.swiftCode, "SWIFT or BIC", 20);
  const db = ctx.db;
  const duplicate = await first(
    db,
    "SELECT id FROM wire_beneficiaries WHERE user_id = ? AND routing_number = ? AND account_number = ?",
    [user.id, routing, number],
  );
  if (duplicate) throw new ApiError(400, "That recipient is already saved.");
  const beneficiaryId = await insertId(
    db,
    "INSERT INTO wire_beneficiaries (user_id, name, bank_name, account_type, address, " +
      "routing_number, account_number, account_last4, swift_code, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [user.id, name, bank, accountType, address, routing, number, number.slice(-4), swift, isoNow()],
  );
  const row = await first(db, "SELECT * FROM wire_beneficiaries WHERE id = ?", [beneficiaryId]);
  await audit(
    db, user.id, "saved recipient", "beneficiary", beneficiaryId,
    `${name} · ${bank} ••${number.slice(-4)}`,
  );
  return ctx.json(201, { beneficiary: beneficiaryJson(row) });
}

export async function customerBeneficiaryDelete(ctx, beneficiaryId) {
  const user = await ctx.requireUser("customer");
  const db = ctx.db;
  const row = await first(
    db,
    "SELECT * FROM wire_beneficiaries WHERE id = ? AND user_id = ?",
    [beneficiaryId, user.id],
  );
  if (!row) throw new ApiError(404, "Recipient not found.");
  await run(db, "DELETE FROM wire_beneficiaries WHERE id = ?", [beneficiaryId]);
  await run(db, "UPDATE wire_requests SET beneficiary_id = NULL WHERE beneficiary_id = ?", [beneficiaryId]);
  await audit(db, user.id, "removed recipient", "beneficiary", beneficiaryId, row.name);
  return ctx.json(200, { ok: true });
}

export async function customerCardRequestCreate(ctx) {
  const user = await ctx.requireUser("customer");
  if (user.must_change_password) {
    throw new ApiError(403, "Choose your own password before requesting a card.");
  }
  const data = await ctx.readJson();
  const brand = cleanCardBrand(data.cardBrand || "visa");
  const cardholder = cleanText(data.cardholderName, "Cardholder name", 80) || user.name;
  const db = ctx.db;
  const existing = await first(
    db,
    "SELECT 1 AS found FROM accounts WHERE user_id = ? AND type = 'card' AND status != 'closed'",
    [user.id],
  );
  if (existing) throw new ApiError(400, "You already have a card.");
  const waiting = await first(
    db,
    "SELECT 1 AS found FROM card_requests WHERE user_id = ? AND status = 'pending'",
    [user.id],
  );
  if (waiting) throw new ApiError(409, "You already have a card request in progress.");
  const funded = await first(
    db,
    "SELECT 1 AS found FROM accounts WHERE user_id = ? AND type != 'card' AND status = 'active'",
    [user.id],
  );
  if (!funded) throw new ApiError(400, "A card can be requested once an account is open.");
  const now = isoNow();
  const requestId = await insertId(
    db,
    "INSERT INTO card_requests (user_id, brand, cardholder_name, status, created_at) VALUES (?, ?, ?, 'pending', ?)",
    [user.id, brand, cardholder, now],
  );
  const brandName = CARD_BRAND_NAMES[brand] || "new";
  await notify(
    db, user.id, "Card request received",
    `We received your request for a ${brandName} card. It will appear here once it is ready.`,
    "card",
  );
  await audit(db, user.id, "requested card", "card_request", requestId, `${cardholder} · ${brand}`);
  const row = await first(db, "SELECT * FROM card_requests WHERE id = ?", [requestId]);
  return ctx.json(201, { cardRequest: cardRequestJson(row) });
}

export async function customerCardRequestCancel(ctx, requestId) {
  const user = await ctx.requireUser("customer");
  const db = ctx.db;
  const row = await first(
    db,
    "SELECT * FROM card_requests WHERE id = ? AND user_id = ?",
    [requestId, user.id],
  );
  if (!row) throw new ApiError(404, "Card request not found.");
  if (row.status !== "pending") throw new ApiError(400, "This card request can no longer be cancelled.");
  await run(db, "UPDATE card_requests SET status = 'cancelled', decided_at = ? WHERE id = ?", [isoNow(), requestId]);
  await audit(db, user.id, "cancelled card request", "card_request", requestId, "");
  return ctx.json(200, { ok: true });
}

export async function customerLoanCreate(ctx) {
  const user = await ctx.requireUser("customer");
  if (user.must_change_password) {
    throw new ApiError(403, "Change your temporary password before requesting money.");
  }
  const data = await ctx.readJson();
  const accountId = cleanInt(data.accountId, "Account", 1);
  const amount = cleanInt(data.amountCents, "Amount", 10_000, 5_000_000);
  const term = cleanInt(data.termMonths, "Term", 6, 36);
  if (![6, 12, 24, 36].includes(term)) {
    throw new ApiError(400, "Choose a 6, 12, 24 or 36 month term.");
  }
  const purpose = cleanText(data.purpose, "Purpose", 120, true);
  const db = ctx.db;
  const account = await first(db, "SELECT * FROM accounts WHERE id = ? AND user_id = ?", [accountId, user.id]);
  if (!account) throw new ApiError(404, "Account not found.");
  if (account.status !== "active" || account.type === "card") {
    throw new ApiError(400, "Choose an active checking or savings account.");
  }
  const waiting = await first(db, "SELECT 1 AS found FROM loans WHERE user_id = ? AND status = 'pending'", [user.id]);
  if (waiting) throw new ApiError(409, "You already have a loan request in progress.");
  const monthly = Math.floor((amount + term - 1) / term);
  const now = isoNow();
  const loanId = await insertId(
    db,
    "INSERT INTO loans (user_id, account_id, principal_cents, balance_cents, term_months, " +
      "monthly_payment_cents, purpose, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
    [user.id, accountId, amount, amount, term, monthly, purpose, now],
  );
  await notify(db, user.id, "Loan request received", `Your request for ${amount2(amount)} is pending.`, "loan");
  await audit(db, user.id, "requested loan", "loan", loanId, `${amount2(amount)} · ${term} months`);
  const row = await first(
    db,
    "SELECT l.*, a.name AS account_name, a.last4 AS account_last4 " +
      "FROM loans l JOIN accounts a ON a.id = l.account_id WHERE l.id = ?",
    [loanId],
  );
  return ctx.json(201, { loan: loanJson(row) });
}

export async function customerLoanCancel(ctx, loanId) {
  const user = await ctx.requireUser("customer");
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM loans WHERE id = ? AND user_id = ?", [loanId, user.id]);
  if (!row) throw new ApiError(404, "Loan request not found.");
  if (row.status !== "pending") throw new ApiError(400, "This loan request can no longer be cancelled.");
  await run(db, "UPDATE loans SET status = 'cancelled' WHERE id = ?", [loanId]);
  await notify(
    db, user.id, "Loan request cancelled",
    `Your request for ${amount2(row.principal_cents)} was cancelled.`, "loan",
  );
  await audit(db, user.id, "cancelled loan request", "loan", loanId, "");
  return ctx.json(200, { ok: true });
}

export async function customerLoanRepay(ctx, loanId) {
  const user = await ctx.requireUser("customer");
  if (user.must_change_password) {
    throw new ApiError(403, "Change your temporary password before moving money.");
  }
  const data = await ctx.readJson();
  const db = ctx.db;
  const loan = await first(db, "SELECT * FROM loans WHERE id = ? AND user_id = ?", [loanId, user.id]);
  if (!loan) throw new ApiError(404, "Loan not found.");
  if (loan.status !== "approved") throw new ApiError(400, "This loan is not open for payments.");
  const account = await first(
    db,
    "SELECT * FROM accounts WHERE id = ? AND user_id = ?",
    [loan.account_id, user.id],
  );
  if (!account) throw new ApiError(404, "Account not found.");
  if (account.status !== "active" || account.type === "card") {
    throw new ApiError(400, "Choose an active checking or savings account.");
  }
  const requested = data.amountCents;
  let amount = requested === null || requested === undefined || requested === ""
    ? loan.monthly_payment_cents
    : cleanInt(requested, "Amount", 1, 100_000_000);
  const pendingRow = await first(
    db,
    "SELECT COALESCE(SUM(amount_cents), 0) AS total FROM money_requests " +
      "WHERE loan_id = ? AND kind = 'loan_repay' AND status = 'pending'",
    [loanId],
  );
  const pendingTotal = Number((pendingRow && pendingRow.total) || 0);
  const remainingAvailable = Math.max(0, loan.balance_cents - pendingTotal);
  if (remainingAvailable <= 0) {
    throw new ApiError(400, "A loan payment for this balance is already pending.");
  }
  amount = Math.min(amount, remainingAvailable);
  if (amount <= 0) throw new ApiError(400, "This loan is already repaid.");
  await checkPin(ctx, user, data);
  if ((await availableCents(db, account.id)) < amount) {
    throw new ApiError(400, "That is more than the available balance.");
  }
  const now = isoNow();
  const description = "Loan payment";
  const txn = await createPendingTransaction(
    db, account.id, description, "Loans", -amount, "Futurebank loan", user.id, now,
  );
  await createMoneyRequest(db, {
    user_id: user.id,
    kind: "loan_repay",
    account_id: account.id,
    loan_id: loanId,
    amount_cents: amount,
    description,
    category: "Loans",
    counterparty: "Futurebank loan",
    transaction_id: txn.id,
    reference: txn.reference,
    created_at: now,
  });
  await audit(db, user.id, "submitted loan payment", "loan", loanId, amount2(amount));
  const row = await first(
    db,
    "SELECT l.*, a.name AS account_name, a.last4 AS account_last4 " +
      "FROM loans l JOIN accounts a ON a.id = l.account_id WHERE l.id = ?",
    [loanId],
  );
  return ctx.json(200, { loan: loanJson(row), amountCents: amount });
}
