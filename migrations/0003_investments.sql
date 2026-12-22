-- Investment plans, separate investment wallets, wallet transfers and investments.

CREATE TABLE IF NOT EXISTS investment_plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    tagline TEXT NOT NULL DEFAULT '',
    invest_cents INTEGER NOT NULL CHECK (invest_cents > 0),
    payout_cents INTEGER NOT NULL CHECK (payout_cents >= invest_cents),
    term_days INTEGER NOT NULL CHECK (term_days >= 1),
    accent TEXT NOT NULL DEFAULT 'emerald'
        CHECK (accent IN ('emerald', 'navy', 'blue', 'violet', 'amber', 'slate')),
    enabled INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 100,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_investment_plans_name
    ON investment_plans(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_investment_plans_order
    ON investment_plans(enabled, sort_order, id);

INSERT INTO investment_plans (name, tagline, invest_cents, payout_cents, term_days, accent, enabled, sort_order, created_at, updated_at)
SELECT 'Starter', 'Your first step into investing — five times your capital after 30 days.',
       100000, 500000, 30, 'emerald', 1, 10, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
WHERE NOT EXISTS (SELECT 1 FROM investment_plans WHERE name = 'Starter');

INSERT INTO investment_plans (name, tagline, invest_cents, payout_cents, term_days, accent, enabled, sort_order, created_at, updated_at)
SELECT 'Plus', 'Our flagship plan — five times your capital after 60 days.',
       1000000, 5000000, 60, 'navy', 1, 20, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
WHERE NOT EXISTS (SELECT 1 FROM investment_plans WHERE name = 'Plus');

CREATE TABLE IF NOT EXISTS investment_wallets (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS investment_transfers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('deposit', 'withdraw')),
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'completed', 'declined', 'cancelled')),
    transaction_id INTEGER REFERENCES transactions(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by INTEGER REFERENCES users(id),
    decision_token TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_investment_transfers_user
    ON investment_transfers(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_investment_transfers_status
    ON investment_transfers(status, created_at DESC);

CREATE TABLE IF NOT EXISTS investments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    plan_id INTEGER REFERENCES investment_plans(id) ON DELETE SET NULL,
    plan_name TEXT NOT NULL,
    invest_cents INTEGER NOT NULL CHECK (invest_cents > 0),
    payout_cents INTEGER NOT NULL CHECK (payout_cents >= invest_cents),
    term_days INTEGER NOT NULL CHECK (term_days >= 1),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'active', 'declined', 'cancelled', 'matured')),
    reference TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    started_at TEXT,
    matures_at TEXT,
    matured_at TEXT,
    decided_at TEXT,
    decided_by INTEGER REFERENCES users(id),
    decision_token TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_investments_user
    ON investments(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_investments_status
    ON investments(status, created_at DESC);
