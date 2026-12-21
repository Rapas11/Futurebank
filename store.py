"""SQLite schema and small database helpers."""

from __future__ import annotations

import random
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

from security import new_reference

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    phone TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL CHECK (role IN ('customer', 'admin')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    password_hash TEXT NOT NULL,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    address_line TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT '',
    zip TEXT NOT NULL DEFAULT '',
    hide_balances INTEGER NOT NULL DEFAULT 0,
    activity_alerts INTEGER NOT NULL DEFAULT 1,
    reward_points INTEGER NOT NULL DEFAULT 0,
    savings_goal_cents INTEGER NOT NULL DEFAULT 2500000,
    language TEXT NOT NULL DEFAULT 'en',
    avatar BLOB,
    avatar_mime TEXT NOT NULL DEFAULT '',
    avatar_updated_at TEXT,
    created_at TEXT NOT NULL,
    last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS login_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ip TEXT NOT NULL DEFAULT '',
    occurred_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('checking', 'savings', 'card')),
    last4 TEXT NOT NULL,
    account_number TEXT NOT NULL DEFAULT '',
    balance_cents INTEGER NOT NULL DEFAULT 0,
    credit_limit_cents INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen', 'closed')),
    cardholder_name TEXT NOT NULL DEFAULT '',
    card_brand TEXT NOT NULL DEFAULT '',
    card_expiry TEXT NOT NULL DEFAULT '',
    meta TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    description TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'General',
    amount_cents INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'pending')),
    occurred_at TEXT NOT NULL,
    reference TEXT NOT NULL,
    counterparty TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_id INTEGER REFERENCES users(id),
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id INTEGER,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payees (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Bills',
    account_ref TEXT NOT NULL DEFAULT '',
    autopay INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scheduled_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    payee_id INTEGER REFERENCES payees(id) ON DELETE SET NULL,
    payee_name TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    next_date TEXT NOT NULL,
    cadence TEXT NOT NULL DEFAULT 'once' CHECK (cadence IN ('once', 'monthly')),
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'account',
    read_at TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS support_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'closed')),
    reply TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    replied_at TEXT
);

CREATE TABLE IF NOT EXISTS support_replies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES support_messages(id) ON DELETE CASCADE,
    author TEXT NOT NULL CHECK (author IN ('customer', 'support')),
    author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deposits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    amount_cents INTEGER NOT NULL,
    check_number TEXT NOT NULL DEFAULT '',
    sender_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    created_at TEXT NOT NULL,
    reviewed_at TEXT,
    reviewed_by INTEGER REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS external_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bank_name TEXT NOT NULL,
    account_last4 TEXT NOT NULL,
    nickname TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS offer_activations (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    offer_key TEXT NOT NULL,
    activated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, offer_key)
);

CREATE TABLE IF NOT EXISTS redemptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    points INTEGER NOT NULL,
    amount_cents INTEGER NOT NULL,
    account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS budgets (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category TEXT NOT NULL,
    limit_cents INTEGER NOT NULL,
    PRIMARY KEY (user_id, category)
);

CREATE TABLE IF NOT EXISTS recent_recipients (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    last_sent_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS card_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    brand TEXT NOT NULL DEFAULT '',
    cardholder_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'declined', 'cancelled')),
    account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by INTEGER REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS wire_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    recipient_name TEXT NOT NULL,
    bank_name TEXT NOT NULL,
    routing_number TEXT NOT NULL,
    account_number TEXT NOT NULL,
    account_last4 TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    memo TEXT NOT NULL DEFAULT '',
    transaction_id INTEGER REFERENCES transactions(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'sent', 'declined', 'cancelled')),
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by INTEGER REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS wire_beneficiaries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    bank_name TEXT NOT NULL,
    account_type TEXT NOT NULL DEFAULT 'checking'
        CHECK (account_type IN ('checking', 'savings')),
    address TEXT NOT NULL DEFAULT '',
    routing_number TEXT NOT NULL,
    account_number TEXT NOT NULL,
    account_last4 TEXT NOT NULL,
    swift_code TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS loans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    principal_cents INTEGER NOT NULL,
    balance_cents INTEGER NOT NULL,
    term_months INTEGER NOT NULL,
    monthly_payment_cents INTEGER NOT NULL,
    purpose TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'declined', 'cancelled', 'repaid')),
    created_at TEXT NOT NULL,
    approved_at TEXT,
    next_due_at TEXT,
    decided_by INTEGER REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS money_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN (
        'transfer', 'payment', 'send', 'external', 'loan_repay', 'scheduled', 'rewards'
    )),
    account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    to_account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
    recipient_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    external_account_id INTEGER REFERENCES external_accounts(id) ON DELETE SET NULL,
    loan_id INTEGER REFERENCES loans(id) ON DELETE SET NULL,
    amount_cents INTEGER NOT NULL DEFAULT 0,
    points INTEGER NOT NULL DEFAULT 0,
    description TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'General',
    counterparty TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'completed', 'declined', 'cancelled')),
    transaction_id INTEGER REFERENCES transactions(id) ON DELETE SET NULL,
    reference TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by INTEGER REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(user_id);
CREATE INDEX IF NOT EXISTS idx_txns_account ON transactions(account_id);
CREATE INDEX IF NOT EXISTS idx_txns_occurred ON transactions(occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payees_user ON payees(user_id);
CREATE INDEX IF NOT EXISTS idx_scheduled_user ON scheduled_payments(user_id, next_date);
CREATE INDEX IF NOT EXISTS idx_deposits_user ON deposits(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_card_requests_user ON card_requests(user_id, status);
CREATE INDEX IF NOT EXISTS idx_wires_user ON wire_requests(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wires_status ON wire_requests(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_beneficiaries_user ON wire_beneficiaries(user_id, name);
CREATE INDEX IF NOT EXISTS idx_loans_user ON loans(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_loans_status ON loans(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_money_requests_status ON money_requests(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_money_requests_user ON money_requests(user_id, created_at DESC);
"""

OFFERS = [
    {
        "key": "corner-coffee",
        "merchant": "Corner Coffee",
        "description": "5% back on coffee runs, up to $10",
        "mark": "CC",
        "ink": "#a9611a",
        "tint": "#fdf0e3",
    },
    {
        "key": "metro-market",
        "merchant": "Metro Market",
        "description": "3% back on groceries, up to $25",
        "mark": "MM",
        "ink": "#1b5fa8",
        "tint": "#eaf2fe",
    },
    {
        "key": "summit-wireless",
        "merchant": "Summit Wireless",
        "description": "$20 back after 2 phone payments",
        "mark": "SW",
        "ink": "#5a45b8",
        "tint": "#f0eefb",
    },
]

DEFAULT_BUDGETS = {
    "Groceries": 65_000,
    "Dining": 45_000,
    "Shopping": 40_000,
    "Transport": 25_000,
    "Bills": 45_000,
}


def utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(microsecond=0)


def iso(dt: datetime) -> str:
    return dt.isoformat().replace("+00:00", "Z")


def iso_now() -> str:
    return iso(utc_now())


def connect(db_path: str | Path) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path), timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def audit(conn: sqlite3.Connection, actor_id: int | None, action: str, target_type: str,
          target_id: int | None, detail: str = "") -> None:
    conn.execute(
        "INSERT INTO audit_log (actor_id, action, target_type, target_id, detail, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (actor_id, action, target_type, target_id, detail, iso_now()),
    )


def notify(conn: sqlite3.Connection, user_id: int, title: str, body: str,
           kind: str = "account") -> None:
    conn.execute(
        "INSERT INTO notifications (user_id, title, body, kind, created_at) VALUES (?, ?, ?, ?, ?)",
        (user_id, title, body, kind, iso_now()),
    )


def month_start(moment: datetime) -> datetime:
    return moment.replace(day=1, hour=0, minute=0, second=0, microsecond=0)


def add_month(moment: datetime) -> datetime:
    year = moment.year + (1 if moment.month == 12 else 0)
    month = 1 if moment.month == 12 else moment.month + 1
    day = min(moment.day, 28)
    return moment.replace(year=year, month=month, day=day)


def held_cents(conn: sqlite3.Connection, account_id: int) -> int:
    held = conn.execute(
        "SELECT COALESCE(SUM(-amount_cents), 0) FROM transactions "
        "WHERE account_id = ? AND status = 'pending' AND amount_cents < 0",
        (account_id,),
    ).fetchone()[0]
    return max(0, int(held or 0))


def available_cents(conn: sqlite3.Connection, account_id: int) -> int:
    row = conn.execute(
        "SELECT balance_cents FROM accounts WHERE id = ?", (account_id,)
    ).fetchone()
    if not row:
        return 0
    return row["balance_cents"] - held_cents(conn, account_id)


def create_pending_transaction(
    conn: sqlite3.Connection,
    account_id: int,
    description: str,
    category: str,
    amount_cents: int,
    counterparty: str = "",
    created_by: int | None = None,
    occurred_at: str | None = None,
    reference: str | None = None,
) -> tuple[int, str]:
    now = occurred_at or iso_now()
    ref = reference or new_reference()
    txn_id = conn.execute(
        "INSERT INTO transactions (account_id, description, category, amount_cents, status, "
        "occurred_at, reference, counterparty, created_by, created_at) "
        "VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)",
        (
            account_id, description[:100], category, amount_cents, now, ref,
            counterparty, created_by, now,
        ),
    ).lastrowid
    return txn_id, ref


def create_money_request(
    conn: sqlite3.Connection,
    *,
    user_id: int,
    kind: str,
    account_id: int | None,
    amount_cents: int = 0,
    points: int = 0,
    description: str = "",
    category: str = "General",
    counterparty: str = "",
    note: str = "",
    to_account_id: int | None = None,
    recipient_user_id: int | None = None,
    external_account_id: int | None = None,
    loan_id: int | None = None,
    transaction_id: int | None = None,
    reference: str = "",
    created_at: str | None = None,
) -> int:
    now = created_at or iso_now()
    return conn.execute(
        "INSERT INTO money_requests (user_id, kind, account_id, to_account_id, "
        "recipient_user_id, external_account_id, loan_id, amount_cents, points, "
        "description, category, counterparty, note, status, transaction_id, reference, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)",
        (
            user_id, kind, account_id, to_account_id, recipient_user_id,
            external_account_id, loan_id, amount_cents, points, description[:100],
            category, counterparty, note, transaction_id, reference, now,
        ),
    ).lastrowid


def run_due_payments(conn: sqlite3.Connection, user_id: int) -> list[sqlite3.Row]:
    """Queue scheduled payments that are due as pending money requests."""
    now = utc_now()
    due = conn.execute(
        "SELECT * FROM scheduled_payments WHERE user_id = ? AND next_date <= ? ORDER BY next_date",
        (user_id, iso(now)),
    ).fetchall()
    processed = []
    for item in due:
        processed.append(item)
        account = conn.execute(
            "SELECT * FROM accounts WHERE id = ? AND user_id = ?", (item["account_id"], user_id)
        ).fetchone()
        if not account or account["status"] != "active" or account["type"] == "card":
            conn.execute(
                "UPDATE scheduled_payments SET next_date = ? WHERE id = ?",
                (iso(now + timedelta(days=1)), item["id"]),
            )
            notify(
                conn, user_id, "Scheduled payment paused",
                f"{item['payee_name']} could not be paid because the account is not available. "
                "We will try again tomorrow.",
                "payment",
            )
            continue
        if available_cents(conn, account["id"]) < item["amount_cents"]:
            conn.execute(
                "UPDATE scheduled_payments SET next_date = ? WHERE id = ?",
                (iso(now + timedelta(days=1)), item["id"]),
            )
            notify(
                conn, user_id, "Scheduled payment needs funds",
                f"{item['payee_name']} for {item['amount_cents'] / 100:,.2f} could not be paid. "
                "Add money and we will try again tomorrow.",
                "payment",
            )
            continue
        stamp = iso(now)
        description = f"Scheduled payment to {item['payee_name']}"
        txn_id, reference = create_pending_transaction(
            conn, account["id"], description, "Bills", -item["amount_cents"],
            counterparty=item["payee_name"], occurred_at=stamp,
        )
        create_money_request(
            conn,
            user_id=user_id,
            kind="scheduled",
            account_id=account["id"],
            amount_cents=item["amount_cents"],
            description=description,
            category="Bills",
            counterparty=item["payee_name"],
            transaction_id=txn_id,
            reference=reference,
            created_at=stamp,
        )
        notify(
            conn, user_id, "Scheduled payment pending",
            f"{item['amount_cents'] / 100:,.2f} to {item['payee_name']} from {account['name']} "
            "is processing.",
            "payment",
        )
        if item["cadence"] == "monthly":
            conn.execute(
                "UPDATE scheduled_payments SET next_date = ? WHERE id = ?",
                (iso(add_month(datetime.fromisoformat(item["next_date"].replace("Z", "+00:00")))), item["id"]),
            )
        else:
            conn.execute("DELETE FROM scheduled_payments WHERE id = ?", (item["id"],))
    return processed


def _ensure_columns(conn: sqlite3.Connection) -> None:
    additions = {
        "users": {
            "address_line": "TEXT NOT NULL DEFAULT ''",
            "city": "TEXT NOT NULL DEFAULT ''",
            "state": "TEXT NOT NULL DEFAULT ''",
            "zip": "TEXT NOT NULL DEFAULT ''",
            "hide_balances": "INTEGER NOT NULL DEFAULT 0",
            "activity_alerts": "INTEGER NOT NULL DEFAULT 1",
            "reward_points": "INTEGER NOT NULL DEFAULT 0",
            "savings_goal_cents": "INTEGER NOT NULL DEFAULT 2500000",
            "language": "TEXT NOT NULL DEFAULT 'en'",
            "avatar": "BLOB",
            "avatar_mime": "TEXT NOT NULL DEFAULT ''",
            "avatar_updated_at": "TEXT",
            "pin_hash": "TEXT NOT NULL DEFAULT ''",
            "pin_failed": "INTEGER NOT NULL DEFAULT 0",
            "pin_locked_until": "TEXT",
        },
        "accounts": {
            "account_number": "TEXT NOT NULL DEFAULT ''",
            "cardholder_name": "TEXT NOT NULL DEFAULT ''",
            "card_brand": "TEXT NOT NULL DEFAULT ''",
            "card_expiry": "TEXT NOT NULL DEFAULT ''",
        },
        "transactions": {
            "counterparty": "TEXT NOT NULL DEFAULT ''",
        },
        "deposits": {
            "sender_name": "TEXT NOT NULL DEFAULT ''",
        },
        "wire_requests": {
            "account_type": "TEXT NOT NULL DEFAULT 'checking'",
            "recipient_address": "TEXT NOT NULL DEFAULT ''",
            "swift_code": "TEXT NOT NULL DEFAULT ''",
            "purpose": "TEXT NOT NULL DEFAULT ''",
            "beneficiary_id": "INTEGER",
            "transaction_id": "INTEGER",
        },
        "support_messages": {
            "customer_read_at": "TEXT",
            "support_read_at": "TEXT",
        },
    }
    for table, fields in additions.items():
        columns = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}
        for name, ddl in fields.items():
            if name not in columns:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {ddl}")


def new_account_number(conn: sqlite3.Connection | None = None) -> str:
    """Return an unused ten-digit account number."""
    rng = random.SystemRandom()
    for _ in range(100):
        number = str(rng.randint(1_000_000_000, 9_999_999_999))
        if conn is None:
            return number
        exists = conn.execute(
            "SELECT 1 FROM accounts WHERE account_number = ?", (number,)
        ).fetchone()
        if not exists:
            return number
    raise RuntimeError("Could not allocate an account number.")


def _ensure_account_numbers(conn: sqlite3.Connection) -> None:
    rows = conn.execute(
        "SELECT id FROM accounts WHERE account_number IS NULL OR account_number = ''"
    ).fetchall()
    for row in rows:
        conn.execute(
            "UPDATE accounts SET account_number = ? WHERE id = ?",
            (new_account_number(conn), row["id"]),
        )
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_number "
        "ON accounts(account_number) WHERE account_number != ''"
    )


def _migrate_support_threads(conn: sqlite3.Connection) -> None:
    existing = conn.execute("SELECT COUNT(*) AS total FROM support_replies").fetchone()["total"]
    if existing:
        return
    rows = conn.execute(
        "SELECT id, reply, replied_at FROM support_messages WHERE reply != ''"
    ).fetchall()
    for row in rows:
        conn.execute(
            "INSERT INTO support_replies (ticket_id, author, author_id, body, created_at) "
            "VALUES (?, 'support', NULL, ?, ?)",
            (row["id"], row["reply"], row["replied_at"] or iso_now()),
        )


def _rename_opening_balance(conn: sqlite3.Connection) -> None:
    conn.execute(
        "UPDATE transactions SET description = 'Initial deposit' WHERE description = 'Opening balance'"
    )


def init_db(db_path: str | Path) -> None:
    conn = connect(db_path)
    try:
        # Use SQLite's rollback journal instead of WAL.  WAL needs shared-memory
        # mmap of the -wal/-shm files, which is unreliable on network
        # filesystems such as PythonAnywhere's NFS home directories and can
        # make every request fail with "disk I/O error".  Rollback mode works
        # on both local and NFS storage; this app's write volume is tiny.
        conn.execute("PRAGMA journal_mode = DELETE")
        conn.executescript(SCHEMA)
        _ensure_columns(conn)
        _ensure_account_numbers(conn)
        _migrate_support_threads(conn)
        _rename_opening_balance(conn)
        conn.commit()
    finally:
        conn.close()
