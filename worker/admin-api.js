import {
  ApiError,
  accountJson,
  allocateLast4,
  all,
  audit,
  auditJson,
  blobBytes,
  cleanCardBrand,
  cleanCardExpiry,
  cleanEmail,
  cleanInt,
  cleanIso,
  cleanLast4,
  cleanText,
  createCardAccount,
  depositJson,
  ensureAccountNumbers,
  first,
  generateTempPassword,
  hashPassword,
  insertId,
  iso,
  isoNow,
  loanJson,
  loginJson,
  newAccountNumber,
  newReference,
  notificationJson,
  notify,
  openEverydayChecking,
  prep,
  payeeJson,
  run,
  scheduledJson,
  supportJson,
  txnJson,
  userJson,
} from "./shared.js";

function nowSecondsLast4() {
  return String(Math.floor(Date.now() / 1000) % 10000).padStart(4, "0");
}

function signedCents(n) {
  return `${n >= 0 ? "+" : ""}${n}`;
}

export async function adminOverview(ctx) {
  await ctx.requireUser("admin");
  const db = ctx.db;
  const scalar = async (sql) => {
    const row = await first(db, sql);
    const key = row ? Object.keys(row)[0] : null;
    return row && key ? Number(row[key] || 0) : 0;
  };
  const customers = await scalar("SELECT COUNT(*) AS n FROM users WHERE role = 'customer'");
  const activeCustomers = await scalar(
    "SELECT COUNT(*) AS n FROM users WHERE role = 'customer' AND status = 'active'",
  );
  const accounts = await scalar("SELECT COUNT(*) AS n FROM accounts WHERE status != 'closed'");
  const activeAccounts = await scalar("SELECT COUNT(*) AS n FROM accounts WHERE status = 'active'");
  const frozenAccounts = await scalar("SELECT COUNT(*) AS n FROM accounts WHERE status = 'frozen'");
  const closedAccounts = await scalar("SELECT COUNT(*) AS n FROM accounts WHERE status = 'closed'");
  const pending = await scalar("SELECT COUNT(*) AS n FROM transactions WHERE status = 'pending'");
  const totalBalance = await scalar(
    "SELECT COALESCE(SUM(balance_cents), 0) AS n FROM accounts WHERE status != 'closed'",
  );
  const pendingDeposits = await scalar("SELECT COUNT(*) AS n FROM deposits WHERE status = 'pending'");
  const openTickets = await scalar("SELECT COUNT(*) AS n FROM support_messages WHERE status = 'open'");
  const pendingWires = await scalar("SELECT COUNT(*) AS n FROM wire_requests WHERE status = 'pending'");
  const pendingCardRequests = await scalar(
    "SELECT COUNT(*) AS n FROM card_requests WHERE status = 'pending'",
  );
  const pendingLoans = await scalar("SELECT COUNT(*) AS n FROM loans WHERE status = 'pending'");
  const pendingMoneyRequests = await scalar(
    "SELECT COUNT(*) AS n FROM money_requests WHERE status = 'pending'",
  );
  const pendingInvestmentTransfers = await scalar(
    "SELECT COUNT(*) AS n FROM investment_transfers WHERE status = 'pending'",
  );
  const pendingInvestments = await scalar(
    "SELECT COUNT(*) AS n FROM investments WHERE status = 'pending'",
  );
  const activeInvestments = await scalar(
    "SELECT COUNT(*) AS n FROM investments WHERE status = 'active'",
  );
  const maturedInvestments = await scalar(
    "SELECT COUNT(*) AS n FROM investments WHERE status = 'matured'",
  );
  const walletBalance = await scalar(
    "SELECT COALESCE(SUM(balance_cents), 0) AS n FROM investment_wallets",
  );
  const recentAccounts = await all(
    db,
    "SELECT a.*, u.name AS owner_name, u.email AS owner_email " +
      "FROM accounts a JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 6",
  );
  const recentAudit = await all(
    db,
    "SELECT l.*, u.name AS actor_name FROM audit_log l " +
      "LEFT JOIN users u ON u.id = l.actor_id ORDER BY l.created_at DESC, l.id DESC LIMIT 8",
  );
  return ctx.json(200, {
    stats: {
      customers,
      activeCustomers,
      accounts,
      activeAccounts,
      frozenAccounts,
      closedAccounts,
      pendingTransactions: pending,
      pendingDeposits,
      openTickets,
      pendingWires,
      pendingCardRequests,
      pendingLoans,
      pendingMoneyRequests,
      pendingInvestmentTransfers,
      pendingInvestments,
      activeInvestments,
      maturedInvestments,
      investmentWalletBalanceCents: walletBalance,
      totalBalanceCents: totalBalance,
    },
    recentAccounts: recentAccounts.map(accountJson),
    recentAudit: recentAudit.map(auditJson),
  });
}

export async function adminCustomers(ctx) {
  await ctx.requireUser("admin");
  const q = (ctx.query.q || "").trim();
  const like = `%${q}%`;
  const rows = await all(
    ctx.db,
    "SELECT u.*, COUNT(a.id) AS account_count, " +
      "COALESCE(SUM(CASE WHEN a.status != 'closed' THEN a.balance_cents ELSE 0 END), 0) AS total_cents " +
      "FROM users u LEFT JOIN accounts a ON a.user_id = u.id " +
      "WHERE u.role = 'customer' AND (? = '' OR u.name LIKE ? OR u.email LIKE ? OR u.phone LIKE ?) " +
      "GROUP BY u.id ORDER BY u.created_at DESC, u.id DESC",
    [q, like, like, like],
  );
  return ctx.json(200, {
    customers: rows.map((row) => ({
      ...userJson(row),
      accountCount: Number(row.account_count),
      totalBalanceCents: Number(row.total_cents),
    })),
  });
}

export async function adminCustomerCreate(ctx) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const name = cleanText(data.name, "Name", 80, true);
  const email = cleanEmail(data.email);
  const phone = cleanText(data.phone, "Phone", 40);
  const tempPassword = generateTempPassword();
  const db = ctx.db;
  const existing = await first(db, "SELECT id FROM users WHERE email = ?", [email]);
  if (existing) throw new ApiError(409, "A user with that email already exists.");
  const passwordHash = await hashPassword(tempPassword, ctx.env);
  const now = isoNow();
  let userId;
  try {
    userId = await insertId(
      db,
      "INSERT INTO users (name, email, phone, role, status, password_hash, " +
        "must_change_password, created_at) VALUES (?, ?, ?, 'customer', 'active', ?, 1, ?)",
      [name, email, phone, passwordHash, now],
    );
  } catch (err) {
    if (String((err && err.message) || err).includes("UNIQUE")) {
      throw new ApiError(409, "A user with that email already exists.");
    }
    throw err;
  }
  const checking = await openEverydayChecking(db, userId);
  await notify(
    db, userId, "Welcome to Futurebank",
    "Your profile is ready and your Everyday Checking account is open with a $0.00 balance. Change your temporary password, then set your PIN to start moving money.",
    "account",
  );
  await audit(db, admin.id, "created customer", "user", userId, `${name} · ${email} · Everyday Checking opened`);
  const user = await first(db, "SELECT * FROM users WHERE id = ?", [userId]);
  return ctx.json(201, { customer: userJson(user), tempPassword, account: accountJson(checking) });
}

export async function adminCustomerUpdate(ctx, customerId) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM users WHERE id = ? AND role = 'customer'", [customerId]);
  if (!row) throw new ApiError(404, "Customer not found.");
  const name = cleanText("name" in data ? data.name : row.name, "Name", 80, true);
  const email = cleanEmail("email" in data ? data.email : row.email);
  const phone = cleanText("phone" in data ? data.phone : row.phone, "Phone", 40);
  const address = cleanText("addressLine" in data ? data.addressLine : row.address_line, "Street address", 120);
  const city = cleanText("city" in data ? data.city : row.city, "City", 60);
  const state = cleanText("state" in data ? data.state : row.state, "State", 40);
  const zipCode = cleanText("zip" in data ? data.zip : row.zip, "ZIP code", 12);
  const status = "status" in data ? data.status : row.status;
  if (status !== "active" && status !== "suspended") {
    throw new ApiError(400, "Invalid customer status.");
  }
  const conflict = await first(db, "SELECT id FROM users WHERE email = ? AND id != ?", [email, customerId]);
  if (conflict) throw new ApiError(409, "A user with that email already exists.");
  await run(
    db,
    "UPDATE users SET name = ?, email = ?, phone = ?, address_line = ?, city = ?, state = ?, " +
      "zip = ?, status = ? WHERE id = ?",
    [name, email, phone, address, city, state, zipCode, status, customerId],
  );
  if (status === "suspended") {
    await run(db, "DELETE FROM sessions WHERE user_id = ?", [customerId]);
  }
  const changes = [];
  for (const [label, before, after] of [
    ["name", row.name, name],
    ["email", row.email, email],
    ["phone", row.phone, phone],
    ["status", row.status, status],
  ]) {
    if (before !== after) changes.push(`${label}: ${before || "—"} → ${after || "—"}`);
  }
  await audit(
    db, admin.id, "updated customer", "user", customerId,
    changes.join("; ") || "No changes",
  );
  const updated = await first(db, "SELECT * FROM users WHERE id = ?", [customerId]);
  return ctx.json(200, { customer: userJson(updated) });
}

export async function adminCustomerReset(ctx, customerId) {
  const admin = await ctx.requireUser("admin");
  const tempPassword = generateTempPassword();
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM users WHERE id = ? AND role = 'customer'", [customerId]);
  if (!row) throw new ApiError(404, "Customer not found.");
  const passwordHash = await hashPassword(tempPassword, ctx.env);
  await run(
    db,
    "UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?",
    [passwordHash, customerId],
  );
  await run(db, "DELETE FROM sessions WHERE user_id = ?", [customerId]);
  await audit(db, admin.id, "reset password", "user", customerId, row.email);
  return ctx.json(200, { ok: true, tempPassword });
}

export async function adminCustomerDetail(ctx, customerId) {
  await ctx.requireUser("admin");
  const db = ctx.db;
  const customer = await first(db, "SELECT * FROM users WHERE id = ? AND role = 'customer'", [customerId]);
  if (!customer) throw new ApiError(404, "Customer not found.");
  const accounts = await all(db, "SELECT * FROM accounts WHERE user_id = ? ORDER BY id", [customerId]);
  const txns = await all(
    db,
    "SELECT t.*, a.name AS account_name, a.last4 AS account_last4 " +
      "FROM transactions t JOIN accounts a ON a.id = t.account_id " +
      "WHERE a.user_id = ? ORDER BY t.occurred_at DESC, t.id DESC LIMIT 200",
    [customerId],
  );
  const payees = await all(db, "SELECT * FROM payees WHERE user_id = ? ORDER BY name", [customerId]);
  const scheduled = await all(
    db,
    "SELECT * FROM scheduled_payments WHERE user_id = ? ORDER BY next_date",
    [customerId],
  );
  const support = await all(
    db,
    "SELECT * FROM support_messages WHERE user_id = ? ORDER BY created_at DESC",
    [customerId],
  );
  const supportReplies = await all(
    db,
    "SELECT r.* FROM support_replies r JOIN support_messages s ON s.id = r.ticket_id " +
      "WHERE s.user_id = ? ORDER BY r.id",
    [customerId],
  );
  const repliesByTicket = new Map();
  for (const reply of supportReplies) {
    if (!repliesByTicket.has(reply.ticket_id)) repliesByTicket.set(reply.ticket_id, []);
    repliesByTicket.get(reply.ticket_id).push(reply);
  }
  const deposits = await all(
    db,
    "SELECT d.*, a.name AS account_name, a.last4 AS account_last4 FROM deposits d " +
      "JOIN accounts a ON a.id = d.account_id WHERE d.user_id = ? ORDER BY d.created_at DESC",
    [customerId],
  );
  const loans = await all(
    db,
    "SELECT l.*, a.name AS account_name, a.last4 AS account_last4 FROM loans l " +
      "JOIN accounts a ON a.id = l.account_id WHERE l.user_id = ? " +
      "ORDER BY l.created_at DESC, l.id DESC",
    [customerId],
  );
  const loginEvents = await all(
    db,
    "SELECT * FROM login_events WHERE user_id = ? ORDER BY occurred_at DESC LIMIT 20",
    [customerId],
  );
  const notifications = await all(
    db,
    "SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 30",
    [customerId],
  );
  const totalBalance = accounts
    .filter((row) => row.status !== "closed")
    .reduce((sum, row) => sum + Number(row.balance_cents), 0);
  return ctx.json(200, {
    customer: {
      ...userJson(customer),
      accountCount: accounts.length,
      totalBalanceCents: totalBalance,
    },
    accounts: accounts.map(accountJson),
    transactions: txns.map(txnJson),
    payees: payees.map(payeeJson),
    scheduled: scheduled.map(scheduledJson),
    support: support.map((row) => supportJson(row, repliesByTicket.get(row.id) || [])),
    deposits: deposits.map(depositJson),
    loans: loans.map(loanJson),
    loginEvents: loginEvents.map(loginJson),
    notifications: notifications.map(notificationJson),
  });
}

export async function adminCustomerAvatar(ctx, customerId) {
  await ctx.requireUser("admin");
  const row = await first(
    ctx.db,
    "SELECT avatar, avatar_mime FROM users WHERE id = ? AND role = 'customer'",
    [customerId],
  );
  const bytes = row ? blobBytes(row.avatar) : null;
  if (!row || !bytes || !bytes.length) throw new ApiError(404, "No profile photo.");
  return ctx.image(bytes, row.avatar_mime || "image/jpeg");
}

export async function adminAccounts(ctx) {
  await ctx.requireUser("admin");
  await ensureAccountNumbers(ctx.db);
  const q = (ctx.query.q || "").trim();
  const status = (ctx.query.status || "").trim();
  const customerId = (ctx.query.customerId || "").trim();
  const like = `%${q}%`;
  const clauses = [
    "(? = '' OR a.name LIKE ? OR a.last4 LIKE ? OR a.account_number LIKE ? OR u.name LIKE ? OR u.email LIKE ?)",
  ];
  const params = [q, like, like, like, like, like];
  if (status === "active" || status === "frozen" || status === "closed") {
    clauses.push("a.status = ?");
    params.push(status);
  }
  if (/^\d+$/.test(customerId)) {
    clauses.push("a.user_id = ?");
    params.push(parseInt(customerId, 10));
  }
  const rows = await all(
    ctx.db,
    "SELECT a.*, u.name AS owner_name, u.email AS owner_email " +
      `FROM accounts a JOIN users u ON u.id = a.user_id WHERE ${clauses.join(" AND ")} ORDER BY a.id DESC`,
    params,
  );
  const accountPayloads = rows.map(accountJson);
  const groups = new Map();
  for (const account of accountPayloads) {
    const key = account.userId;
    if (!groups.has(key)) {
      groups.set(key, {
        userId: key,
        ownerName: account.ownerName || "",
        ownerEmail: account.ownerEmail || "",
        accountCount: 0,
        totalBalanceCents: 0,
        accounts: [],
      });
    }
    const group = groups.get(key);
    group.accountCount += 1;
    if (account.status !== "closed") group.totalBalanceCents += Number(account.balanceCents || 0);
    group.accounts.push(account);
  }
  return ctx.json(200, { accounts: accountPayloads, customers: Array.from(groups.values()) });
}

const AUTO_FILL_NAMES = [
  "Whole Foods Market", "Trader Joe's", "Starbucks", "Shell", "Uber", "Lyft", "Target",
  "Amazon", "Netflix", "Spotify", "Apple Store", "Chevron", "CVS Pharmacy", "Walgreens",
  "Home Depot", "IKEA", "Delta Air Lines", "Marriott", "Chipotle", "Local Coffee Co.",
  "City Water & Power", "Comcast", "Verizon", "Planet Fitness", "Barnes & Noble",
  "Blue Bottle Coffee", "Pacific Gas", "Metro Transit", "Safeway", "Costco",
  "Trader Joe's", "Panera Bread", "DoorDash", "Airbnb", "Best Buy",
];
const AUTO_FILL_PLACES = [
  "Austin, TX", "San Francisco, CA", "New York, NY", "Seattle, WA", "Chicago, IL",
  "Denver, CO", "Miami, FL", "Boston, MA", "Portland, OR", "Atlanta, GA",
  "Phoenix, AZ", "Dallas, TX", "San Diego, CA", "Nashville, TN", "Charlotte, NC",
];
const AUTO_FILL_CREDIT_PARTIES = [
  "Northwind Payroll", "Brightline LLC", "Acme Studio", "Summit Partners", "Freelance Client",
  "Interest Payment", "Refund · Amazon", "Transfer from Savings", "Dividend Payout",
  "Consulting Invoice", "Riverside Rentals", "Tax Refund",
];
const AUTO_FILL_DEBIT_CATEGORIES = [
  ["Groceries", "Grocery store purchase"], ["Dining", "Restaurant and coffee"],
  ["Transport", "Fuel and rides"], ["Shopping", "Retail purchase"],
  ["Bills", "Monthly bill payment"], ["Entertainment", "Streaming and leisure"],
  ["Health", "Pharmacy and wellness"], ["Travel", "Travel booking"],
];
const AUTO_FILL_BRANDS = ["visa", "mastercard", "amex", "discover"];

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function randomBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function autoFillIso(ms) {
  return iso(new Date(ms));
}

export async function adminAccountAutoFill(ctx, accountId) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const years = cleanInt(
    "years" in data ? data.years : data.rangeYears,
    "Date range", 1, 10,
  );
  if (![1, 3, 5, 10].includes(years)) {
    throw new ApiError(400, "Choose a date range of 1, 3, 5 or 10 years.");
  }
  const db = ctx.db;
  const account = await first(db, "SELECT * FROM accounts WHERE id = ?", [accountId]);
  if (!account) throw new ApiError(404, "Account not found.");
  const customer = await first(db, "SELECT * FROM users WHERE id = ? AND role = 'customer'", [account.user_id]);
  if (!customer) throw new ApiError(404, "Customer not found.");
  const nowMs = Date.now();
  const startMs = nowMs - years * 365 * 86400_000;
  const spanMs = Math.max(86400_000, nowMs - startMs - 2 * 86400_000);
  const count = Math.min(140, 36 + years * 14);
  const batch = [];
  let net = 0;
  let lastMs = startMs;
  for (let i = 0; i < count; i += 1) {
    const fraction = (i + 0.5) / count;
    const jitter = randomBetween(-Math.floor(spanMs / count / 2), Math.floor(spanMs / count / 2));
    let occurredMs = Math.max(startMs, Math.min(nowMs - 3600_000, Math.round(startMs + spanMs * fraction + jitter)));
    if (occurredMs <= lastMs) occurredMs = Math.min(nowMs - 3600_000, lastMs + 600_000);
    lastMs = occurredMs;
    const isCredit = Math.random() < 0.3;
    let description;
    let category;
    let counterparty;
    let amountCents;
    if (isCredit) {
      const party = pick(AUTO_FILL_CREDIT_PARTIES);
      category = party.includes("Payroll") ? "Income" : "Deposits";
      description = `${category} · ${party}`;
      counterparty = party;
      amountCents = randomBetween(1200, 420000);
      if (category === "Income") amountCents = randomBetween(180000, 520000);
    } else {
      const [cat, desc] = pick(AUTO_FILL_DEBIT_CATEGORIES);
      const party = pick(AUTO_FILL_NAMES);
      const place = pick(AUTO_FILL_PLACES);
      category = cat;
      description = `${desc} · ${party}`;
      counterparty = `${party} · ${place}`;
      amountCents = -randomBetween(350, cat === "Bills" || cat === "Travel" ? 68000 : 24000);
    }
    net += amountCents;
    batch.push(
      prep(
        db,
        "INSERT INTO transactions (account_id, description, category, amount_cents, status, " +
          "occurred_at, reference, counterparty, created_by, created_at) " +
          "VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)",
        [
          accountId, description.slice(0, 100), category, amountCents,
          autoFillIso(occurredMs), newReference(), counterparty, admin.id, autoFillIso(nowMs),
        ],
      ),
    );
  }
  if (net !== 0) {
    batch.push(
      prep(
        db,
        "UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?",
        [net, autoFillIso(nowMs), accountId],
      ),
    );
  }

  let cardsCreated = 0;
  let accountsCreated = 0;
  let plansCreated = 0;
  const cardRows = await all(
    db,
    "SELECT id FROM accounts WHERE user_id = ? AND type = 'card' AND status != 'closed'",
    [customer.id],
  );
  if (cardRows.length < 2) {
    const brand = pick(AUTO_FILL_BRANDS);
    const limit = randomBetween(3000, 20000) * 100;
    const cardId = await createCardAccount(db, customer.id, brand, customer.name, limit);
    cardsCreated += 1;
    let cardNet = 0;
    for (let i = 0; i < 10; i += 1) {
      const occurredMs = Math.round(startMs + spanMs * ((i + 0.7) / 11));
      const party = pick(AUTO_FILL_NAMES);
      const place = pick(AUTO_FILL_PLACES);
      const amount = -randomBetween(450, 18500);
      cardNet += amount;
      batch.push(
        prep(
          db,
          "INSERT INTO transactions (account_id, description, category, amount_cents, status, " +
            "occurred_at, reference, counterparty, created_by, created_at) " +
            "VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)",
          [
            cardId, `${brand.toUpperCase()} card purchase · ${party}`.slice(0, 100), "Shopping", amount,
            autoFillIso(occurredMs), newReference(), `${party} · ${place}`, admin.id, autoFillIso(nowMs),
          ],
        ),
      );
    }
    batch.push(
      prep(db, "UPDATE accounts SET balance_cents = ?, updated_at = ? WHERE id = ?", [cardNet, autoFillIso(nowMs), cardId]),
    );
  }

  const bankRows = await all(
    db,
    "SELECT id FROM accounts WHERE user_id = ? AND type IN ('checking', 'savings') AND status != 'closed'",
    [customer.id],
  );
  if (bankRows.length < 2) {
    const last4 = await allocateLast4(db);
    const number = await newAccountNumber(db);
    const opening = randomBetween(800, 12500) * 100;
    const openedMs = Math.round(startMs + spanMs * 0.22);
    const savingsId = await insertId(
      db,
      "INSERT INTO accounts (user_id, name, type, last4, account_number, balance_cents, " +
        "credit_limit_cents, status, cardholder_name, card_brand, card_expiry, meta, created_at, updated_at) " +
        "VALUES (?, 'High-Yield Savings', 'savings', ?, ?, ?, 0, 'active', '', '', '', '', ?, ?)",
      [customer.id, last4, number, opening, autoFillIso(openedMs), autoFillIso(nowMs)],
    );
    accountsCreated += 1;
    batch.push(
      prep(
        db,
        "INSERT INTO transactions (account_id, description, category, amount_cents, status, " +
          "occurred_at, reference, counterparty, created_by, created_at) " +
          "VALUES (?, 'Opening deposit · High-Yield Savings', 'Deposits', ?, 'completed', ?, ?, ?, ?, ?)",
        [
          savingsId, opening, autoFillIso(openedMs), newReference(), customer.name, admin.id, autoFillIso(nowMs),
        ],
      ),
    );
  }

  const existingPlan = await first(
    db,
    "SELECT id FROM investments WHERE user_id = ? AND status = 'active' LIMIT 1",
    [customer.id],
  );
  if (!existingPlan) {
    const plan = await first(
      db,
      "SELECT * FROM investment_plans WHERE enabled = 1 ORDER BY RANDOM() LIMIT 1",
    );
    if (plan) {
      const startedMs = nowMs - randomBetween(20, Math.min(300, years * 180)) * 86400_000;
      const maturityMs = Math.max(nowMs + 5 * 86400_000, startedMs + Number(plan.term_days) * 86400_000);
      await run(
        db,
        "INSERT OR IGNORE INTO investment_wallets (user_id, balance_cents, created_at, updated_at) VALUES (?, 0, ?, ?)",
        [customer.id, autoFillIso(nowMs), autoFillIso(nowMs)],
      );
      await run(
        db,
        "INSERT INTO investments (user_id, plan_id, plan_name, invest_cents, payout_cents, term_days, " +
          "status, reference, created_at, started_at, matures_at, decided_at, decided_by) " +
          "VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)",
        [
          customer.id, plan.id, plan.name, plan.invest_cents, plan.payout_cents, plan.term_days,
          newReference(), autoFillIso(startedMs), autoFillIso(startedMs), autoFillIso(maturityMs),
          autoFillIso(startedMs), admin.id,
        ],
      );
      plansCreated += 1;
    }
  }

  await db.batch(batch);
  await audit(
    db, admin.id, "auto-filled test data", "account", accountId,
    `${customer.email} · ${years} year range · ${count} transactions · ${cardsCreated} cards · ${accountsCreated} accounts · ${plansCreated} active plans`,
  );
  const updated = await first(db, "SELECT * FROM accounts WHERE id = ?", [accountId]);
  return ctx.json(200, {
    ok: true,
    accountId,
    years,
    transactionsCreated: count,
    cardsCreated,
    accountsCreated,
    plansCreated,
    account: accountJson(updated),
  });
}

export async function adminAccountCreate(ctx) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const customerId = cleanInt(data.customerId, "Customer", 1);
  const name = cleanText(data.name, "Account name", 60, true);
  const kind = data.type;
  if (kind !== "checking" && kind !== "savings" && kind !== "card") {
    throw new ApiError(400, "Choose an account type.");
  }
  const last4 = cleanLast4(data.last4 || nowSecondsLast4());
  const openingRaw = "openingBalanceCents" in data ? data.openingBalanceCents : 0;
  const opening = cleanInt(openingRaw, "Starting amount", -9_000_000_000, 9_000_000_000);
  const openingDescription =
    cleanText(data.openingDescription, "Transaction description", 80) || "Initial deposit";
  const limitRaw = "creditLimitCents" in data ? data.creditLimitCents : 0;
  const limit = cleanInt(limitRaw, "Credit limit", 0, 9_000_000_000);
  const meta = cleanText(data.meta, "Footnote", 80);
  let cardholder = cleanText(data.cardholderName, "Cardholder name", 80);
  const brand = kind === "card" ? cleanCardBrand(data.cardBrand || "other") : "";
  const expiry = kind === "card" ? cleanCardExpiry(data.cardExpiry) : "";
  const db = ctx.db;
  const customer = await first(db, "SELECT * FROM users WHERE id = ? AND role = 'customer'", [customerId]);
  if (!customer) throw new ApiError(404, "Customer not found.");
  if (kind === "card" && !cardholder) cardholder = customer.name;
  const now = isoNow();
  const accountNumber = await newAccountNumber(db);
  const accountId = await insertId(
    db,
    "INSERT INTO accounts (user_id, name, type, last4, account_number, balance_cents, " +
      "credit_limit_cents, status, cardholder_name, card_brand, card_expiry, meta, " +
      "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)",
    [
      customerId, name, kind, last4, accountNumber, opening, limit,
      cardholder, brand, expiry, meta, now, now,
    ],
  );
  if (opening) {
    await run(
      db,
      "INSERT INTO transactions (account_id, description, category, amount_cents, status, " +
        "occurred_at, reference, created_by, created_at) VALUES (?, ?, 'Adjustment', ?, " +
        "'completed', ?, ?, ?, ?)",
      [accountId, openingDescription, opening, now, newReference(), admin.id, now],
    );
  }
  await audit(
    db, admin.id, "created account", "account", accountId,
    `${customer.name} · ${name} ••${last4}`,
  );
  const row = await first(
    db,
    "SELECT a.*, u.name AS owner_name, u.email AS owner_email FROM accounts a " +
      "JOIN users u ON u.id = a.user_id WHERE a.id = ?",
    [accountId],
  );
  return ctx.json(201, { account: accountJson(row) });
}

export async function adminAccountUpdate(ctx, accountId) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM accounts WHERE id = ?", [accountId]);
  if (!row) throw new ApiError(404, "Account not found.");
  const name = cleanText("name" in data ? data.name : row.name, "Account name", 60, true);
  const kind = "type" in data ? data.type : row.type;
  if (kind !== "checking" && kind !== "savings" && kind !== "card") {
    throw new ApiError(400, "Choose an account type.");
  }
  const last4 = cleanLast4("last4" in data ? data.last4 : row.last4);
  const limit = cleanInt(
    "creditLimitCents" in data ? data.creditLimitCents : row.credit_limit_cents,
    "Credit limit", 0, 9_000_000_000,
  );
  const meta = cleanText("meta" in data ? data.meta : row.meta, "Footnote", 80);
  const status = "status" in data ? data.status : row.status;
  if (status !== "active" && status !== "frozen" && status !== "closed") {
    throw new ApiError(400, "Invalid account status.");
  }
  let cardholder = cleanText(
    "cardholderName" in data ? data.cardholderName : row.cardholder_name,
    "Cardholder name", 80,
  );
  const brand = kind === "card"
    ? cleanCardBrand("cardBrand" in data ? data.cardBrand : (row.card_brand || "other"))
    : "";
  const expiry = kind === "card"
    ? cleanCardExpiry("cardExpiry" in data ? data.cardExpiry : row.card_expiry)
    : "";
  if (kind === "card" && !cardholder) cardholder = row.cardholder_name;
  await run(
    db,
    "UPDATE accounts SET name = ?, type = ?, last4 = ?, credit_limit_cents = ?, " +
      "meta = ?, status = ?, cardholder_name = ?, card_brand = ?, card_expiry = ?, " +
      "updated_at = ? WHERE id = ?",
    [
      name, kind, last4, limit, meta, status, cardholder, brand, expiry,
      isoNow(), accountId,
    ],
  );
  const changes = [];
  for (const [label, before, after] of [
    ["name", row.name, name],
    ["type", row.type, kind],
    ["last4", row.last4, last4],
    ["limit", row.credit_limit_cents, limit],
    ["status", row.status, status],
    ["cardholder", row.cardholder_name, cardholder],
    ["brand", row.card_brand, brand],
    ["expiry", row.card_expiry, expiry],
  ]) {
    if (before !== after) changes.push(`${label}: ${before} → ${after}`);
  }
  await audit(
    db, admin.id, "updated account", "account", accountId,
    changes.join("; ") || "No changes",
  );
  const updated = await first(
    db,
    "SELECT a.*, u.name AS owner_name, u.email AS owner_email FROM accounts a " +
      "JOIN users u ON u.id = a.user_id WHERE a.id = ?",
    [accountId],
  );
  return ctx.json(200, { account: accountJson(updated) });
}

export async function adminAccountStatus(ctx, accountId) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const status = data.status;
  if (status !== "active" && status !== "frozen" && status !== "closed") {
    throw new ApiError(400, "Invalid account status.");
  }
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM accounts WHERE id = ?", [accountId]);
  if (!row) throw new ApiError(404, "Account not found.");
  await run(db, "UPDATE accounts SET status = ?, updated_at = ? WHERE id = ?", [status, isoNow(), accountId]);
  const action = {
    frozen: "froze account",
    active: "unfroze account",
    closed: "closed account",
  }[status];
  await audit(db, admin.id, action, "account", accountId, `${row.name} ••${row.last4}`);
  return ctx.json(200, { ok: true, status });
}

export async function adminAccountAdjust(ctx, accountId) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const amount = cleanInt(data.amountCents, "Amount", -9_000_000_000, 9_000_000_000);
  if (amount === 0) throw new ApiError(400, "Enter an amount other than zero.");
  const reason = cleanText(data.reason, "Reason", 100, true);
  const db = ctx.db;
  const row = await first(db, "SELECT * FROM accounts WHERE id = ?", [accountId]);
  if (!row) throw new ApiError(404, "Account not found.");
  const now = isoNow();
  await run(
    db,
    "UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?",
    [amount, now, accountId],
  );
  await run(
    db,
    "INSERT INTO transactions (account_id, description, category, amount_cents, status, " +
      "occurred_at, reference, created_by, created_at) VALUES (?, ?, 'Adjustment', ?, 'completed', ?, ?, ?, ?)",
    [accountId, `Account adjustment — ${reason}`.slice(0, 100), amount, now, newReference(), admin.id, now],
  );
  await audit(
    db, admin.id, "adjusted balance", "account", accountId,
    `${row.name} ••${row.last4} · ${signedCents(amount)} cents · ${reason}`,
  );
  return ctx.json(200, { ok: true });
}

export async function adminTransactions(ctx) {
  await ctx.requireUser("admin");
  const q = (ctx.query.q || "").trim();
  const status = (ctx.query.status || "").trim();
  const accountId = (ctx.query.accountId || "").trim();
  const like = `%${q}%`;
  const clauses = [
    "(? = '' OR t.description LIKE ? OR t.category LIKE ? OR t.counterparty LIKE ? OR u.name LIKE ? OR a.name LIKE ?)",
  ];
  const params = [q, like, like, like, like, like];
  if (status === "completed" || status === "pending") {
    clauses.push("t.status = ?");
    params.push(status);
  }
  if (/^\d+$/.test(accountId)) {
    clauses.push("t.account_id = ?");
    params.push(parseInt(accountId, 10));
  }
  const rows = await all(
    ctx.db,
    "SELECT t.*, a.name AS account_name, a.last4 AS account_last4, u.name AS owner_name " +
      "FROM transactions t JOIN accounts a ON a.id = t.account_id " +
      `JOIN users u ON u.id = a.user_id WHERE ${clauses.join(" AND ")} ` +
      "ORDER BY t.occurred_at DESC, t.id DESC LIMIT 500",
    params,
  );
  return ctx.json(200, { transactions: rows.map(txnJson) });
}

export async function adminTransactionCreate(ctx) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const accountId = cleanInt(data.accountId, "Account", 1);
  const description = cleanText(data.description, "Description", 100, true);
  const category = cleanText(data.category || "General", "Category", 40);
  const amount = cleanInt(data.amountCents, "Amount", -9_000_000_000, 9_000_000_000);
  if (amount === 0) throw new ApiError(400, "Enter an amount other than zero.");
  const counterparty = cleanText(data.counterparty, "Name", 80);
  const status = "status" in data ? data.status : "completed";
  if (status !== "completed" && status !== "pending") {
    throw new ApiError(400, "Invalid transaction status.");
  }
  const occurred = cleanIso("occurredAt" in data ? data.occurredAt : undefined);
  const db = ctx.db;
  const account = await first(db, "SELECT * FROM accounts WHERE id = ?", [accountId]);
  if (!account) throw new ApiError(404, "Account not found.");
  const now = isoNow();
  await run(
    db,
    "UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?",
    [amount, now, accountId],
  );
  const txnId = await insertId(
    db,
    "INSERT INTO transactions (account_id, description, category, amount_cents, status, " +
      "occurred_at, reference, counterparty, created_by, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [accountId, description, category, amount, status, occurred, newReference(), counterparty, admin.id, now],
  );
  await audit(
    db, admin.id, "created transaction", "transaction", txnId,
    `${description} · ${signedCents(amount)} cents · account ${accountId}`,
  );
  const row = await first(
    db,
    "SELECT t.*, a.name AS account_name, a.last4 AS account_last4, u.name AS owner_name " +
      "FROM transactions t JOIN accounts a ON a.id = t.account_id " +
      "JOIN users u ON u.id = a.user_id WHERE t.id = ?",
    [txnId],
  );
  return ctx.json(201, { transaction: txnJson(row) });
}

async function pendingRequestLinked(db, txnId) {
  return await first(
    db,
    "SELECT 1 AS found FROM money_requests WHERE transaction_id = ? AND status = 'pending' " +
      "UNION ALL SELECT 1 FROM wire_requests WHERE transaction_id = ? AND status = 'pending'",
    [txnId, txnId],
  );
}

export async function adminTransactionUpdate(ctx, txnId) {
  const admin = await ctx.requireUser("admin");
  const data = await ctx.readJson();
  const db = ctx.db;
  const old = await first(db, "SELECT * FROM transactions WHERE id = ?", [txnId]);
  if (!old) throw new ApiError(404, "Transaction not found.");
  if (await pendingRequestLinked(db, txnId)) {
    throw new ApiError(400, "This transaction is linked to a pending request. Process the request first.");
  }
  const accountId = cleanInt("accountId" in data ? data.accountId : old.account_id, "Account", 1);
  const newAccount = await first(db, "SELECT * FROM accounts WHERE id = ?", [accountId]);
  if (!newAccount) throw new ApiError(404, "Account not found.");
  const description = cleanText(
    "description" in data ? data.description : old.description, "Description", 100, true,
  );
  const category = cleanText("category" in data ? data.category : old.category, "Category", 40);
  const amount = cleanInt(
    "amountCents" in data ? data.amountCents : old.amount_cents,
    "Amount", -9_000_000_000, 9_000_000_000,
  );
  if (amount === 0) throw new ApiError(400, "Enter an amount other than zero.");
  const counterparty = cleanText(
    "counterparty" in data ? data.counterparty : old.counterparty, "Name", 80,
  );
  const status = "status" in data ? data.status : old.status;
  if (status !== "completed" && status !== "pending") {
    throw new ApiError(400, "Invalid transaction status.");
  }
  const occurred = cleanIso("occurredAt" in data ? data.occurredAt : old.occurred_at);
  const now = isoNow();
  await run(
    db,
    "UPDATE accounts SET balance_cents = balance_cents - ?, updated_at = ? WHERE id = ?",
    [old.amount_cents, now, old.account_id],
  );
  await run(
    db,
    "UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?",
    [amount, now, accountId],
  );
  await run(
    db,
    "UPDATE transactions SET account_id = ?, description = ?, category = ?, amount_cents = ?, " +
      "status = ?, occurred_at = ?, counterparty = ? WHERE id = ?",
    [accountId, description, category, amount, status, occurred, counterparty, txnId],
  );
  await audit(
    db, admin.id, "updated transaction", "transaction", txnId,
    `${description} · ${signedCents(amount)} cents · account ${accountId}`,
  );
  const row = await first(
    db,
    "SELECT t.*, a.name AS account_name, a.last4 AS account_last4, u.name AS owner_name " +
      "FROM transactions t JOIN accounts a ON a.id = t.account_id " +
      "JOIN users u ON u.id = a.user_id WHERE t.id = ?",
    [txnId],
  );
  return ctx.json(200, { transaction: txnJson(row) });
}

export async function adminTransactionDelete(ctx, txnId) {
  const admin = await ctx.requireUser("admin");
  const db = ctx.db;
  const old = await first(db, "SELECT * FROM transactions WHERE id = ?", [txnId]);
  if (!old) throw new ApiError(404, "Transaction not found.");
  if (await pendingRequestLinked(db, txnId)) {
    throw new ApiError(400, "This transaction is linked to a pending request. Process the request first.");
  }
  await run(
    db,
    "UPDATE accounts SET balance_cents = balance_cents - ?, updated_at = ? WHERE id = ?",
    [old.amount_cents, isoNow(), old.account_id],
  );
  await run(db, "DELETE FROM transactions WHERE id = ?", [txnId]);
  await audit(
    db, admin.id, "deleted transaction", "transaction", txnId,
    `${old.description} · ${signedCents(old.amount_cents)} cents`,
  );
  return ctx.json(200, { ok: true });
}

export async function adminAudit(ctx) {
  await ctx.requireUser("admin");
  const rows = await all(
    ctx.db,
    "SELECT l.*, u.name AS actor_name FROM audit_log l " +
      "LEFT JOIN users u ON u.id = l.actor_id ORDER BY l.created_at DESC, l.id DESC LIMIT 250",
  );
  return ctx.json(200, { audit: rows.map(auditJson) });
}
