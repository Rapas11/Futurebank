-- Manual investment funding: admin-managed bank details, short-lived funding
-- references and manual deposits that never touch customer checking/savings.

CREATE TABLE IF NOT EXISTS investment_funding_details (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    bank_name TEXT NOT NULL,
    account_holder TEXT NOT NULL,
    account_number TEXT NOT NULL,
    routing_number TEXT NOT NULL,
    swift_code TEXT NOT NULL DEFAULT '',
    instructions TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

INSERT OR IGNORE INTO investment_funding_details
    (id, bank_name, account_holder, account_number, routing_number, swift_code, instructions, updated_at, updated_by)
VALUES (
    1,
    'Meridian Trust Bank',
    'Futurebank Investments',
    '0048127395',
    '021000021',
    'MRTBUS33',
    'Send a bank transfer for the exact amount shown, then submit the transfer details below. Include your reference so your deposit can be matched. Deposits are credited to your investment wallet once processing is complete.',
    '2026-01-01T00:00:00Z',
    NULL
);

CREATE TABLE IF NOT EXISTS investment_funding_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    reference TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'used', 'expired')),
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_investment_funding_sessions_user
    ON investment_funding_sessions(user_id, status, expires_at);

CREATE TABLE investment_transfers_new (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('deposit', 'withdraw')),
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'completed', 'declined', 'cancelled')),
    transaction_id INTEGER REFERENCES transactions(id) ON DELETE SET NULL,
    funding_session_id INTEGER REFERENCES investment_funding_sessions(id) ON DELETE SET NULL,
    sender_name TEXT NOT NULL DEFAULT '',
    sender_bank TEXT NOT NULL DEFAULT '',
    reference TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by INTEGER REFERENCES users(id),
    decision_token TEXT NOT NULL DEFAULT ''
);

INSERT INTO investment_transfers_new
    (id, user_id, account_id, direction, amount_cents, status, transaction_id,
     created_at, decided_at, decided_by, decision_token)
SELECT id, user_id, account_id, direction, amount_cents, status, transaction_id,
       created_at, decided_at, decided_by, decision_token
FROM investment_transfers;

DROP TABLE investment_transfers;
ALTER TABLE investment_transfers_new RENAME TO investment_transfers;

CREATE INDEX IF NOT EXISTS idx_investment_transfers_user
    ON investment_transfers(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_investment_transfers_status
    ON investment_transfers(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_investment_transfers_funding_session
    ON investment_transfers(funding_session_id)
    WHERE funding_session_id IS NOT NULL;
