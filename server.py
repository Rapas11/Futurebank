#!/usr/bin/env python3
"""Futurebank: static frontend plus a small JSON API and SQLite persistence.

Run with:  python3 server.py

Everything is stored in a local SQLite file. There are no third-party
dependencies, which keeps the project runnable on the phone.
"""

from __future__ import annotations

import argparse
import base64
import binascii
import csv
import io
import json
import mimetypes
import os
import re
import sqlite3
import threading
import time
import traceback
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

import store
from security import (
    SESSION_COOKIE,
    SESSION_DAYS,
    generate_temp_password,
    hash_password,
    new_reference,
    new_session_token,
    token_digest,
    validate_password,
    verify_password,
)

ROOT = Path(__file__).resolve().parent
DEFAULT_DB = ROOT / "futurebank.db"
MAX_BODY = 4_000_000
STATIC_FILES = {
    "styles.css", "app.js", "i18n.js", "auth.css", "auth.js",
    "signup.js", "setup.js", "admin.css", "admin.js", "home.css",
    "editorial.css", "theme.js",
    "fonts/dm-sans-latin.woff2", "fonts/dm-sans-latin-ext.woff2",
    "fonts/instrument-serif-normal-latin.woff2",
    "fonts/instrument-serif-normal-latin-ext.woff2",
    "fonts/instrument-serif-italic-latin.woff2",
    "fonts/instrument-serif-italic-latin-ext.woff2",
}
PAGE_FILES = {"index.html", "login.html", "signup.html", "admin.html", "admin-setup.html", "home.html"}
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")

LOGIN_LOCK = threading.Lock()
LOGIN_FAILURES: dict[str, list[float]] = {}

# Live support presence and typing. These describe what is happening right now,
# so they live in memory and reset with the server.
STATE_LOCK = threading.Lock()
PRESENCE: dict[int, float] = {}
TYPING: dict[tuple[int, str], float] = {}
PRESENCE_WINDOW = 75.0
TYPING_WINDOW = 6.0


def touch_presence(user_id: int) -> None:
    now = time.time()
    with STATE_LOCK:
        PRESENCE[user_id] = now
        if len(PRESENCE) > 1000:
            for key, stamp in list(PRESENCE.items()):
                if now - stamp > 3600:
                    del PRESENCE[key]


def mark_typing(ticket_id: int, author: str) -> None:
    now = time.time()
    with STATE_LOCK:
        TYPING[(ticket_id, author)] = now
        if len(TYPING) > 2000:
            for key, stamp in list(TYPING.items()):
                if now - stamp > 60:
                    del TYPING[key]


def is_typing(ticket_id: int, author: str) -> bool:
    with STATE_LOCK:
        stamp = TYPING.get((ticket_id, author), 0.0)
    return (time.time() - stamp) <= TYPING_WINDOW


def support_now() -> str:
    """Support messages need sub-second ordering so read receipts stay exact."""
    return datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def support_time(value) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def user_json(row: sqlite3.Row) -> dict:
    keys = row.keys()
    data = {
        "id": row["id"],
        "name": row["name"],
        "email": row["email"],
        "phone": row["phone"],
        "role": row["role"],
        "status": row["status"],
        "mustChangePassword": bool(row["must_change_password"]),
        "createdAt": row["created_at"],
        "lastLoginAt": row["last_login_at"],
    }
    for field, key in (
        ("addressLine", "address_line"),
        ("city", "city"),
        ("state", "state"),
        ("zip", "zip"),
    ):
        if key in keys:
            data[field] = row[key]
    if "hide_balances" in keys:
        data["hideBalances"] = bool(row["hide_balances"])
    if "activity_alerts" in keys:
        data["activityAlerts"] = bool(row["activity_alerts"])
    if "reward_points" in keys:
        data["rewardPoints"] = row["reward_points"]
    if "savings_goal_cents" in keys:
        data["savingsGoalCents"] = row["savings_goal_cents"]
    if "language" in keys:
        data["language"] = row["language"]
    if "avatar_mime" in keys:
        data["hasAvatar"] = bool(row["avatar_mime"])
    if "avatar_updated_at" in keys:
        data["avatarUpdatedAt"] = row["avatar_updated_at"]
    if "pin_hash" in keys:
        data["pinSet"] = bool(row["pin_hash"])
        data["pinLockedUntil"] = row["pin_locked_until"]
    return data


def payee_json(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "category": row["category"],
        "accountRef": row["account_ref"],
        "autopay": bool(row["autopay"]),
        "createdAt": row["created_at"],
    }


def scheduled_json(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "accountId": row["account_id"],
        "payeeId": row["payee_id"],
        "payeeName": row["payee_name"],
        "amountCents": row["amount_cents"],
        "nextDate": row["next_date"],
        "cadence": row["cadence"],
    }


def notification_json(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "title": row["title"],
        "body": row["body"],
        "kind": row["kind"],
        "read": bool(row["read_at"]),
        "createdAt": row["created_at"],
    }


def support_json(row: sqlite3.Row, replies=()) -> dict:
    keys = row.keys()
    customer_read = row["customer_read_at"] if "customer_read_at" in keys else None
    support_read = row["support_read_at"] if "support_read_at" in keys else None

    def read_at(author: str, created: str) -> str | None:
        marker = support_read if author == "customer" else customer_read
        marker_at = support_time(marker)
        created_at = support_time(created)
        if marker_at and created_at and marker_at >= created_at:
            return marker
        return None

    messages = [
        {
            "author": "customer",
            "body": row["body"],
            "createdAt": row["created_at"],
            "readAt": read_at("customer", row["created_at"]),
        },
    ]
    for reply in replies:
        messages.append(
            {
                "author": reply["author"],
                "body": reply["body"],
                "createdAt": reply["created_at"],
                "readAt": read_at(reply["author"], reply["created_at"]),
            }
        )
    data = {
        "id": row["id"],
        "subject": row["subject"],
        "body": row["body"],
        "status": row["status"],
        "reply": row["reply"],
        "messages": messages,
        "createdAt": row["created_at"],
        "repliedAt": row["replied_at"],
        "customerReadAt": customer_read,
        "supportReadAt": support_read,
        "typing": {
            "customer": is_typing(row["id"], "customer"),
            "support": is_typing(row["id"], "support"),
        },
    }
    if "owner_name" in keys:
        data["ownerName"] = row["owner_name"]
    if "owner_email" in keys:
        data["ownerEmail"] = row["owner_email"]
    return data


def support_unread(row: sqlite3.Row, payload: dict, side: str) -> int:
    """Messages the given side has not seen yet."""
    wanted = "support" if side == "customer" else "customer"
    return sum(
        1
        for message in payload["messages"]
        if message["author"] == wanted and not message.get("readAt")
    )


def support_latest(conn: sqlite3.Connection, ticket_id: int, author: str) -> str | None:
    """Created time of the newest message from one author on a ticket."""
    stamps: list[str] = []
    if author == "customer":
        first = conn.execute(
            "SELECT created_at FROM support_messages WHERE id = ?", (ticket_id,)
        ).fetchone()
        if first:
            stamps.append(first["created_at"])
    replies = conn.execute(
        "SELECT created_at FROM support_replies WHERE ticket_id = ? AND author = ?",
        (ticket_id, author),
    ).fetchall()
    stamps.extend(reply["created_at"] for reply in replies)
    dated = []
    for stamp in stamps:
        parsed = support_time(stamp)
        if parsed:
            dated.append((parsed, stamp))
    if not dated:
        return None
    return max(dated)[1]


def support_apply_read(
    conn: sqlite3.Connection, ticket_id: int, side: str, through=None
) -> str | None:
    """Advance one side's read marker to a message they actually saw.

    ``through`` is the newest message time the client displayed. It is clamped
    to the newest message from the other side, and the marker only moves
    forward. That keeps a delayed read request from swallowing a newer reply.
    """
    column = "customer_read_at" if side == "customer" else "support_read_at"
    other = "support" if side == "customer" else "customer"
    row = conn.execute("SELECT * FROM support_messages WHERE id = ?", (ticket_id,)).fetchone()
    if not row:
        return None
    existing = row[column]
    existing_at = support_time(existing)
    latest = support_latest(conn, ticket_id, other)
    latest_at = support_time(latest)
    if latest_at is None:
        return existing
    target = support_time(through) if through is not None else latest_at
    if target is None or target > latest_at:
        target = latest_at
    if existing_at is not None and existing_at >= target:
        return existing
    marker = target.isoformat(timespec="microseconds").replace("+00:00", "Z")
    conn.execute(f"UPDATE support_messages SET {column} = ? WHERE id = ?", (marker, ticket_id))
    return marker


def deposit_json(row: sqlite3.Row) -> dict:
    data = {
        "id": row["id"],
        "accountId": row["account_id"],
        "amountCents": row["amount_cents"],
        "checkNumber": row["check_number"],
        "senderName": row["sender_name"],
        "status": row["status"],
        "createdAt": row["created_at"],
        "reviewedAt": row["reviewed_at"],
    }
    keys = row.keys()
    if "account_name" in keys:
        data["accountName"] = row["account_name"]
        data["accountLast4"] = row["account_last4"]
    if "owner_name" in keys:
        data["ownerName"] = row["owner_name"]
    if "owner_email" in keys:
        data["ownerEmail"] = row["owner_email"]
    return data


def external_json(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "bankName": row["bank_name"],
        "accountLast4": row["account_last4"],
        "nickname": row["nickname"],
        "createdAt": row["created_at"],
    }


def budget_json(row: sqlite3.Row) -> dict:
    return {"category": row["category"], "limitCents": row["limit_cents"]}


def card_request_json(row: sqlite3.Row) -> dict:
    data = {
        "id": row["id"],
        "brand": row["brand"],
        "cardholderName": row["cardholder_name"],
        "status": row["status"],
        "accountId": row["account_id"],
        "createdAt": row["created_at"],
        "decidedAt": row["decided_at"],
    }
    keys = row.keys()
    if "owner_name" in keys:
        data["ownerName"] = row["owner_name"]
        data["ownerEmail"] = row["owner_email"]
    if "account_last4" in keys:
        data["accountLast4"] = row["account_last4"]
    return data


def wire_json(row: sqlite3.Row, full: bool = False) -> dict:
    keys = row.keys()
    data = {
        "id": row["id"],
        "accountId": row["account_id"],
        "recipientName": row["recipient_name"],
        "bankName": row["bank_name"],
        "routingNumber": row["routing_number"],
        "accountLast4": row["account_last4"],
        "amountCents": row["amount_cents"],
        "memo": row["memo"],
        "status": row["status"],
        "createdAt": row["created_at"],
        "decidedAt": row["decided_at"],
    }
    for field, key in (
        ("accountType", "account_type"),
        ("recipientAddress", "recipient_address"),
        ("swiftCode", "swift_code"),
        ("purpose", "purpose"),
    ):
        if key in keys:
            data[field] = row[key]
    if full:
        data["accountNumber"] = row["account_number"]
        if "transaction_id" in keys:
            data["transactionId"] = row["transaction_id"]
    if "account_name" in keys:
        data["accountName"] = row["account_name"]
        data["accountLast4"] = row["account_last4"]
    if "owner_name" in keys:
        data["ownerName"] = row["owner_name"]
        data["ownerEmail"] = row["owner_email"]
    return data


def beneficiary_json(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "bankName": row["bank_name"],
        "accountType": row["account_type"],
        "address": row["address"],
        "routingNumber": row["routing_number"],
        "accountNumber": row["account_number"],
        "accountLast4": row["account_last4"],
        "swiftCode": row["swift_code"],
        "createdAt": row["created_at"],
    }


def redemption_json(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"],
        "points": row["points"],
        "amountCents": row["amount_cents"],
        "accountId": row["account_id"],
        "createdAt": row["created_at"],
    }


def loan_json(row: sqlite3.Row) -> dict:
    keys = row.keys()
    data = {
        "id": row["id"],
        "accountId": row["account_id"],
        "principalCents": row["principal_cents"],
        "balanceCents": row["balance_cents"],
        "termMonths": row["term_months"],
        "monthlyPaymentCents": row["monthly_payment_cents"],
        "purpose": row["purpose"],
        "status": row["status"],
        "createdAt": row["created_at"],
        "approvedAt": row["approved_at"],
        "nextDueAt": row["next_due_at"],
    }
    if "account_name" in keys:
        data["accountName"] = row["account_name"]
        data["accountLast4"] = row["account_last4"]
    if "owner_name" in keys:
        data["ownerName"] = row["owner_name"]
        data["ownerEmail"] = row["owner_email"]
    return data


def money_request_json(row: sqlite3.Row) -> dict:
    keys = row.keys()
    data = {
        "id": row["id"],
        "userId": row["user_id"],
        "kind": row["kind"],
        "accountId": row["account_id"],
        "toAccountId": row["to_account_id"],
        "recipientUserId": row["recipient_user_id"],
        "externalAccountId": row["external_account_id"],
        "loanId": row["loan_id"],
        "amountCents": row["amount_cents"],
        "points": row["points"],
        "description": row["description"],
        "category": row["category"],
        "counterparty": row["counterparty"],
        "note": row["note"],
        "status": row["status"],
        "transactionId": row["transaction_id"],
        "reference": row["reference"],
        "createdAt": row["created_at"],
        "decidedAt": row["decided_at"],
    }
    for key, field in (
        ("owner_name", "ownerName"),
        ("owner_email", "ownerEmail"),
        ("account_name", "accountName"),
        ("account_last4", "accountLast4"),
        ("to_account_name", "toAccountName"),
        ("to_account_last4", "toAccountLast4"),
        ("recipient_name", "recipientName"),
        ("recipient_email", "recipientEmail"),
        ("external_bank_name", "externalBankName"),
        ("external_account_last4", "externalAccountLast4"),
        ("loan_principal_cents", "loanPrincipalCents"),
        ("loan_balance_cents", "loanBalanceCents"),
    ):
        if key in keys:
            data[field] = row[key]
    return data


MONEY_REQUEST_SELECT = (
    "SELECT m.*, u.name AS owner_name, u.email AS owner_email, "
    "a.name AS account_name, a.last4 AS account_last4, "
    "ta.name AS to_account_name, ta.last4 AS to_account_last4, "
    "ru.name AS recipient_name, ru.email AS recipient_email, "
    "ea.bank_name AS external_bank_name, ea.account_last4 AS external_account_last4, "
    "l.principal_cents AS loan_principal_cents, l.balance_cents AS loan_balance_cents "
    "FROM money_requests m "
    "JOIN users u ON u.id = m.user_id "
    "LEFT JOIN accounts a ON a.id = m.account_id "
    "LEFT JOIN accounts ta ON ta.id = m.to_account_id "
    "LEFT JOIN users ru ON ru.id = m.recipient_user_id "
    "LEFT JOIN external_accounts ea ON ea.id = m.external_account_id "
    "LEFT JOIN loans l ON l.id = m.loan_id "
)


def delete_hold_transaction(conn: sqlite3.Connection, txn_id: int | None) -> None:
    if not txn_id:
        return
    row = conn.execute("SELECT status FROM transactions WHERE id = ?", (txn_id,)).fetchone()
    if row and row["status"] == "pending":
        conn.execute("DELETE FROM transactions WHERE id = ?", (txn_id,))


def complete_hold_transaction(
    conn: sqlite3.Connection,
    txn_id: int | None,
    *,
    account_id: int,
    description: str,
    category: str,
    amount_cents: int,
    counterparty: str = "",
    created_by: int | None = None,
    now: str,
) -> None:
    txn = None
    if txn_id:
        txn = conn.execute("SELECT * FROM transactions WHERE id = ?", (txn_id,)).fetchone()
    if txn:
        conn.execute(
            "UPDATE transactions SET status = 'completed' WHERE id = ?", (txn_id,)
        )
        return
    conn.execute(
        "INSERT INTO transactions (account_id, description, category, amount_cents, status, "
        "occurred_at, reference, counterparty, created_by, created_at) "
        "VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)",
        (
            account_id, (description or "Transaction")[:100], category or "General",
            amount_cents, now, new_reference(), counterparty, created_by, now,
        ),
    )


def login_json(row: sqlite3.Row) -> dict:
    return {"id": row["id"], "ip": row["ip"], "occurredAt": row["occurred_at"]}


def session_json(row: sqlite3.Row, current_hash: str | None) -> dict:
    return {
        "id": row["token_hash"][:12],
        "createdAt": row["created_at"],
        "expiresAt": row["expires_at"],
        "current": bool(current_hash and row["token_hash"] == current_hash),
    }


def account_json(row: sqlite3.Row) -> dict:
    data = {
        "id": row["id"],
        "userId": row["user_id"],
        "name": row["name"],
        "type": row["type"],
        "last4": row["last4"],
        "accountNumber": row["account_number"],
        "balanceCents": row["balance_cents"],
        "creditLimitCents": row["credit_limit_cents"],
        "status": row["status"],
        "meta": row["meta"],
        "cardholderName": row["cardholder_name"],
        "cardBrand": row["card_brand"],
        "cardExpiry": row["card_expiry"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }
    keys = row.keys()
    if "owner_name" in keys:
        data["ownerName"] = row["owner_name"]
        data["ownerEmail"] = row["owner_email"]
    return data


def txn_json(row: sqlite3.Row) -> dict:
    data = {
        "id": row["id"],
        "accountId": row["account_id"],
        "description": row["description"],
        "category": row["category"],
        "amountCents": row["amount_cents"],
        "status": row["status"],
        "occurredAt": row["occurred_at"],
        "reference": row["reference"],
        "counterparty": row["counterparty"],
        "createdAt": row["created_at"],
    }
    keys = row.keys()
    if "account_name" in keys:
        data["accountName"] = row["account_name"]
        data["accountLast4"] = row["account_last4"]
    if "owner_name" in keys:
        data["ownerName"] = row["owner_name"]
    return data


def clean_text(value, label: str, max_len: int = 120, required: bool = False) -> str:
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise ApiError(400, f"{label} must be text.")
    value = value.strip()
    if required and not value:
        raise ApiError(400, f"{label} is required.")
    if len(value) > max_len:
        raise ApiError(400, f"{label} is too long.")
    return value


def clean_email(value, required: bool = True) -> str:
    email = clean_text(value, "Email", 160, required).lower()
    if email and not EMAIL_RE.match(email):
        raise ApiError(400, "Enter a valid email address.")
    return email


def clean_int(value, label: str, minimum: int | None = None, maximum: int | None = None) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ApiError(400, f"{label} must be a whole number.")
    if minimum is not None and value < minimum:
        raise ApiError(400, f"{label} is too low.")
    if maximum is not None and value > maximum:
        raise ApiError(400, f"{label} is too high.")
    return value


def clean_iso(value, label: str = "Date") -> str:
    if value in (None, ""):
        return store.iso_now()
    if not isinstance(value, str):
        raise ApiError(400, f"{label} is invalid.")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise ApiError(400, f"{label} is invalid.") from None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return store.iso(parsed.astimezone(timezone.utc).replace(microsecond=0))


SUPPORTED_LANGUAGES = ("en", "es", "fr")


def clean_language(value, default: str = "en") -> str:
    if value is None:
        return default
    if value not in SUPPORTED_LANGUAGES:
        raise ApiError(400, "Choose a supported language.")
    return value


def clean_last4(value) -> str:
    raw = clean_text(value, "Last four digits", 8)
    digits = re.sub(r"\D", "", raw)
    if len(digits) != 4:
        raise ApiError(400, "Enter exactly four digits.")
    return digits


CARD_BRANDS = ("visa", "mastercard", "amex", "discover", "other")
AVATAR_MAX_BYTES = 2_000_000


def clean_card_brand(value) -> str:
    brand = clean_text(value, "Card brand", 20).lower()
    if brand not in CARD_BRANDS:
        raise ApiError(400, "Choose a supported card brand.")
    return brand


def clean_card_expiry(value) -> str:
    text = clean_text(value, "Expiry", 5)
    if not text:
        return ""
    if not re.fullmatch(r"(0[1-9]|1[0-2])/\d{2}", text):
        raise ApiError(400, "Enter the expiry as MM/YY.")
    return text


CARD_BRAND_NAMES = {
    "visa": "Visa",
    "mastercard": "Mastercard",
    "amex": "American Express",
    "discover": "Discover",
    "other": "Futurebank",
}


def new_card_expiry(years: int = 4) -> str:
    moment = store.utc_now()
    return f"{moment.month:02d}/{(moment.year + years) % 100:02d}"


def allocate_last4(conn: sqlite3.Connection) -> str:
    for _ in range(100):
        candidate = f"{int.from_bytes(os.urandom(2), 'big') % 10000:04d}"
        taken = conn.execute(
            "SELECT 1 FROM accounts WHERE last4 = ? AND status != 'closed'", (candidate,)
        ).fetchone()
        if not taken:
            return candidate
    raise ApiError(503, "Could not allocate an account number. Try again.")


def create_card_account(conn: sqlite3.Connection, user_id: int, brand: str, cardholder: str,
                        limit_cents: int, name: str = "") -> int:
    last4 = allocate_last4(conn)
    account_number = store.new_account_number(conn)
    now = store.iso_now()
    label = CARD_BRAND_NAMES.get(brand, "Futurebank")
    return conn.execute(
        "INSERT INTO accounts (user_id, name, type, last4, account_number, balance_cents, "
        "credit_limit_cents, status, cardholder_name, card_brand, card_expiry, meta, "
        "created_at, updated_at) VALUES (?, ?, 'card', ?, ?, 0, ?, 'active', ?, ?, ?, '', ?, ?)",
        (
            user_id, name or f"{label} card", last4, account_number, limit_cents,
            cardholder, brand, new_card_expiry(), now, now,
        ),
    ).lastrowid


def decode_avatar(value) -> tuple[str, bytes]:
    if not isinstance(value, str) or not value:
        raise ApiError(400, "Choose a photo to upload.")
    match = re.fullmatch(
        r"data:(image/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)", value
    )
    if not match:
        raise ApiError(400, "Upload a JPEG, PNG or WebP photo.")
    mime = match.group(1)
    try:
        raw = base64.b64decode(re.sub(r"\s+", "", match.group(2)), validate=True)
    except (ValueError, binascii.Error):
        raise ApiError(400, "The photo could not be read.") from None
    if not raw:
        raise ApiError(400, "The photo is empty.")
    if len(raw) > AVATAR_MAX_BYTES:
        raise ApiError(413, "The photo must be smaller than 2 MB.")
    if mime == "image/jpeg" and not raw.startswith(b"\xff\xd8\xff"):
        raise ApiError(400, "The photo is not a valid JPEG image.")
    if mime == "image/png" and not raw.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ApiError(400, "The photo is not a valid PNG image.")
    if mime == "image/webp" and not (raw.startswith(b"RIFF") and raw[8:12] == b"WEBP"):
        raise ApiError(400, "The photo is not a valid WebP image.")
    return mime, raw


class App:
    def __init__(self, db_path: str | Path = DEFAULT_DB, root: str | Path = ROOT):
        self.db_path = str(db_path)
        self.root = Path(root)

    @contextmanager
    def db(self):
        conn = store.connect(self.db_path)
        try:
            yield conn
        finally:
            conn.close()

    def init(self) -> None:
        store.init_db(self.db_path)


class FuturebankServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, app: App):
        self.app = app
        super().__init__(address, Handler)


class Handler(BaseHTTPRequestHandler):
    server_version = "Futurebank/2.0"
    sys_version = ""

    @property
    def app(self) -> App:
        return self.server.app

    # ---------------------------------------------------------------- helpers

    def log_message(self, fmt: str, *args) -> None:
        print(f"[futurebank] {self.address_string()} {fmt % args}", flush=True)

    def _secure_request(self) -> bool:
        """True when the visitor reached us over HTTPS (directly or via proxy)."""
        if os.environ.get("FUTUREBANK_SECURE") == "1":
            return True
        return bool(getattr(self, "_wsgi_secure", False))

    def _common_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
            "script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; "
            "frame-ancestors 'self'",
        )
        if self._secure_request():
            self.send_header("Strict-Transport-Security", "max-age=31536000; includeSubDomains")

    def _json(self, status: int, payload: dict, cookie: str | None = None) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._common_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        if cookie:
            self.send_header("Set-Cookie", cookie)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _error(self, status: int, message: str) -> None:
        self._json(status, {"error": message})

    def _download(self, filename: str, content: str, ctype: str = "text/csv; charset=utf-8") -> None:
        data = content.encode("utf-8")
        self.send_response(200)
        self._common_headers()
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _image(self, data: bytes, mime: str, status: int = 200) -> None:
        self.send_response(status)
        self._common_headers()
        self.send_header("Content-Type", mime)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Disposition", "inline")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _redirect(self, location: str) -> None:
        self.send_response(303)
        self._common_headers()
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Location", location)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _serve_file(self, name: str, status: int = 200) -> None:
        path = self.app.root / name
        if name not in STATIC_FILES and name not in PAGE_FILES:
            raise ApiError(404, "Not found.")
        if not path.is_file():
            raise ApiError(404, "Not found.")
        data = path.read_bytes()
        ctype = "font/woff2" if name.endswith(".woff2") else (mimetypes.guess_type(name)[0] or "application/octet-stream")
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        self.send_response(status)
        self._common_headers()
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _cookie_value(self, name: str) -> str | None:
        jar = SimpleCookie()
        try:
            jar.load(self.headers.get("Cookie", ""))
        except Exception:
            return None
        morsel = jar.get(name)
        return morsel.value if morsel else None

    def _session_cookie(self, token: str) -> str:
        parts = [
            f"{SESSION_COOKIE}={token}",
            "Path=/",
            "HttpOnly",
            "SameSite=Strict",
            f"Max-Age={SESSION_DAYS * 86400}",
        ]
        if self._secure_request():
            parts.append("Secure")
        return "; ".join(parts)

    def _clear_cookie(self) -> str:
        parts = [f"{SESSION_COOKIE}=", "Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=0"]
        if self._secure_request():
            parts.append("Secure")
        return "; ".join(parts)

    def _current_user(self) -> sqlite3.Row | None:
        token = self._cookie_value(SESSION_COOKIE)
        if not token:
            return None
        with self.app.db() as conn:
            return conn.execute(
                "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id "
                "WHERE s.token_hash = ? AND s.expires_at > ? AND u.status = 'active'",
                (token_digest(token), store.iso_now()),
            ).fetchone()

    def _admin_exists(self) -> bool:
        with self.app.db() as conn:
            return bool(
                conn.execute("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1").fetchone()
            )

    def _require_user(self, role: str | None = None) -> sqlite3.Row:
        user = self._current_user()
        if not user:
            raise ApiError(401, "Sign in to continue.")
        if role and user["role"] != role:
            raise ApiError(403, "You do not have access to this area.")
        touch_presence(user["id"])
        return user

    def _support_agent_online(self) -> bool:
        """True while an administrator is actively using the back office."""
        now = time.time()
        with self.app.db() as conn:
            admins = conn.execute(
                "SELECT id FROM users WHERE role = 'admin' AND status = 'active'"
            ).fetchall()
        with STATE_LOCK:
            return any(now - PRESENCE.get(row["id"], 0.0) <= PRESENCE_WINDOW for row in admins)

    def _read_json(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise ApiError(400, "Invalid request body.") from None
        if length > MAX_BODY:
            raise ApiError(413, "Request is too large.")
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise ApiError(400, "Send valid JSON.") from None
        if not isinstance(payload, dict):
            raise ApiError(400, "Send a JSON object.")
        return payload

    def _check_origin(self) -> None:
        origin = self.headers.get("Origin")
        if not origin:
            return
        host = self.headers.get("Host", "")
        if urlparse(origin).netloc != host:
            raise ApiError(403, "Cross-origin request blocked.")

    def _require_method(self, method: str, expected: str) -> None:
        if method != expected:
            raise ApiError(405, "Method not allowed.")

    def _start_session(self, conn: sqlite3.Connection, user_id: int) -> str:
        token = new_session_token()
        now = store.utc_now()
        conn.execute("DELETE FROM sessions WHERE expires_at <= ?", (store.iso(now),))
        conn.execute(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
            (
                token_digest(token),
                user_id,
                store.iso(now),
                store.iso(now + timedelta(days=SESSION_DAYS)),
            ),
        )
        return token

    # ------------------------------------------------------------------ pages

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_HEAD(self) -> None:
        self._dispatch("HEAD")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_PATCH(self) -> None:
        self._dispatch("PATCH")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")

    def _dispatch(self, method: str) -> None:
        try:
            parsed = urlparse(self.path)
            path = unquote(parsed.path)
            if path != "/":
                path = path.rstrip("/")
            query = {key: values[-1] for key, values in parse_qs(parsed.query).items()}
            if path.startswith("/api/"):
                self._api(method, path, query)
            else:
                self._page(method, path)
        except ApiError as exc:
            self._error(exc.status, exc.message)
        except BrokenPipeError:
            pass
        except Exception:
            traceback.print_exc()
            self._error(500, "Something went wrong on the server.")

    def _page(self, method: str, path: str) -> None:
        if method not in ("GET", "HEAD"):
            raise ApiError(405, "Method not allowed.")

        if path in ("/", "/index.html"):
            user = self._current_user()
            if not user:
                return self._serve_file("home.html")
            if user["role"] == "admin":
                return self._redirect("/admin")
            return self._serve_file("index.html")

        if path == "/home.html":
            user = self._current_user()
            if user:
                return self._redirect("/admin" if user["role"] == "admin" else "/")
            return self._serve_file("home.html")

        if path == "/login":
            user = self._current_user()
            if user:
                return self._redirect("/admin" if user["role"] == "admin" else "/")
            return self._serve_file("login.html")

        if path == "/admin/setup":
            if self._admin_exists():
                return self._redirect("/admin/login")
            return self._serve_file("admin-setup.html")

        if path == "/admin/login":
            if not self._admin_exists():
                return self._redirect("/admin/setup")
            user = self._current_user()
            if user:
                return self._redirect("/admin" if user["role"] == "admin" else "/")
            return self._serve_file("login.html")

        if path == "/signup":
            user = self._current_user()
            if user:
                return self._redirect("/admin" if user["role"] == "admin" else "/")
            return self._serve_file("signup.html")

        if path == "/admin":
            user = self._current_user()
            if not user or user["role"] != "admin":
                return self._redirect("/admin/login")
            return self._serve_file("admin.html")

        if path == "/admin.html":
            return self._redirect("/admin")

        if path.startswith("/api/") and path == "/api/health":
            return self._json(200, {"ok": True})

        if path == "/favicon.ico":
            self.send_response(204)
            self._common_headers()
            self.end_headers()
            return

        name = path.lstrip("/")
        if name in STATIC_FILES:
            return self._serve_file(name)
        if name in PAGE_FILES:
            raise ApiError(404, "Not found.")
        raise ApiError(404, "Not found.")

    # -------------------------------------------------------------------- API

    def _api(self, method: str, path: str, query: dict) -> None:
        if method in ("POST", "PATCH", "DELETE"):
            self._check_origin()

        if path == "/api/health":
            self._require_method(method, "GET")
            return self._json(200, {"ok": True})

        if path == "/api/auth/login":
            self._require_method(method, "POST")
            return self._login()
        if path == "/api/auth/register":
            self._require_method(method, "POST")
            return self._register()
        if path == "/api/auth/setup-admin":
            self._require_method(method, "POST")
            return self._setup_admin()
        if path == "/api/auth/logout":
            self._require_method(method, "POST")
            return self._logout()
        if path == "/api/auth/me":
            self._require_method(method, "GET")
            return self._me()
        if path == "/api/auth/change-password":
            self._require_method(method, "POST")
            return self._change_password()

        if path == "/api/customer/overview":
            self._require_method(method, "GET")
            return self._customer_overview()
        if path == "/api/customer/wires":
            self._require_method(method, "POST")
            return self._customer_wire_create()
        match = re.fullmatch(r"/api/customer/wires/(\d+)/cancel", path)
        if match:
            self._require_method(method, "POST")
            return self._customer_wire_cancel(int(match.group(1)))
        if path == "/api/customer/beneficiaries":
            if method == "GET":
                return self._customer_beneficiaries()
            if method == "POST":
                return self._customer_beneficiary_create()
            raise ApiError(405, "Method not allowed.")
        match = re.fullmatch(r"/api/customer/beneficiaries/(\d+)", path)
        if match:
            self._require_method(method, "DELETE")
            return self._customer_beneficiary_delete(int(match.group(1)))
        if path == "/api/customer/card-requests":
            self._require_method(method, "POST")
            return self._customer_card_request_create()
        match = re.fullmatch(r"/api/customer/card-requests/(\d+)/cancel", path)
        if match:
            self._require_method(method, "POST")
            return self._customer_card_request_cancel(int(match.group(1)))
        if path == "/api/customer/loans":
            self._require_method(method, "POST")
            return self._customer_loan_create()
        match = re.fullmatch(r"/api/customer/loans/(\d+)/cancel", path)
        if match:
            self._require_method(method, "POST")
            return self._customer_loan_cancel(int(match.group(1)))
        match = re.fullmatch(r"/api/customer/loans/(\d+)/repay", path)
        if match:
            self._require_method(method, "POST")
            return self._customer_loan_repay(int(match.group(1)))
        if path == "/api/customer/transfers":
            self._require_method(method, "POST")
            return self._customer_transfer()
        if path == "/api/customer/payments":
            self._require_method(method, "POST")
            return self._customer_payment()
        if path == "/api/customer/profile":
            self._require_method(method, "PATCH")
            return self._customer_profile()
        if path == "/api/customer/avatar":
            if method == "GET":
                return self._customer_avatar_get()
            if method == "PATCH":
                return self._customer_avatar_set()
            if method == "DELETE":
                return self._customer_avatar_delete()
            raise ApiError(405, "Method not allowed.")
        if path == "/api/customer/preferences":
            self._require_method(method, "POST")
            return self._customer_preferences()
        if path == "/api/customer/pin":
            if method == "GET":
                return self._customer_pin_status()
            if method == "POST":
                return self._customer_pin_set()
            raise ApiError(405, "Method not allowed.")
        if path == "/api/customer/send":
            self._require_method(method, "POST")
            return self._customer_send()
        if path == "/api/customer/payees":
            if method == "GET":
                return self._customer_payees()
            if method == "POST":
                return self._customer_payee_create()
            raise ApiError(405, "Method not allowed.")
        if path == "/api/customer/scheduled":
            self._require_method(method, "POST")
            return self._customer_scheduled_create()
        if path == "/api/customer/notifications/read":
            self._require_method(method, "POST")
            return self._customer_notifications_read()
        if path == "/api/customer/support":
            if method == "GET":
                return self._customer_support_list()
            self._require_method(method, "POST")
            return self._customer_support_create()
        match = re.fullmatch(r"/api/customer/support/(\d+)/messages", path)
        if match:
            self._require_method(method, "POST")
            return self._customer_support_reply(int(match.group(1)))
        match = re.fullmatch(r"/api/customer/support/(\d+)/read", path)
        if match:
            self._require_method(method, "POST")
            return self._customer_support_read(int(match.group(1)))
        match = re.fullmatch(r"/api/customer/support/(\d+)/typing", path)
        if match:
            self._require_method(method, "POST")
            return self._customer_support_typing(int(match.group(1)))
        if path == "/api/customer/deposits":
            self._require_method(method, "POST")
            return self._customer_deposit_create()
        if path == "/api/customer/external-accounts":
            self._require_method(method, "POST")
            return self._customer_external_create()
        if path == "/api/customer/external-transfer":
            self._require_method(method, "POST")
            return self._customer_external_transfer()
        if path == "/api/customer/budgets":
            self._require_method(method, "POST")
            return self._customer_budget_save()
        if path == "/api/customer/rewards/redeem":
            self._require_method(method, "POST")
            return self._customer_redeem()
        if path == "/api/customer/statements.csv":
            self._require_method(method, "GET")
            return self._customer_statement(query)
        if path == "/api/customer/sessions/revoke":
            self._require_method(method, "POST")
            return self._customer_session_revoke()

        match = re.fullmatch(r"/api/customer/payees/(\d+)", path)
        if match:
            payee_id = int(match.group(1))
            if method == "PATCH":
                return self._customer_payee_update(payee_id)
            if method == "DELETE":
                return self._customer_payee_delete(payee_id)
            raise ApiError(405, "Method not allowed.")

        match = re.fullmatch(r"/api/customer/scheduled/(\d+)", path)
        if match:
            self._require_method(method, "DELETE")
            return self._customer_scheduled_delete(int(match.group(1)))

        match = re.fullmatch(r"/api/customer/external-accounts/(\d+)", path)
        if match:
            self._require_method(method, "DELETE")
            return self._customer_external_delete(int(match.group(1)))

        match = re.fullmatch(r"/api/customer/budgets/([^/]+)", path)
        if match:
            self._require_method(method, "DELETE")
            return self._customer_budget_delete(unquote(match.group(1)))

        match = re.fullmatch(r"/api/customer/offers/([a-z0-9-]+)/activate", path)
        if match:
            self._require_method(method, "POST")
            return self._customer_offer_toggle(match.group(1))

        match = re.fullmatch(r"/api/customer/accounts/(\d+)/lock", path)
        if match:
            self._require_method(method, "POST")
            return self._customer_card_lock(int(match.group(1)))

        if path == "/api/admin/support":
            self._require_method(method, "GET")
            return self._admin_support()
        if path == "/api/admin/deposits":
            self._require_method(method, "GET")
            return self._admin_deposits()

        match = re.fullmatch(r"/api/admin/support/(\d+)/reply", path)
        if match:
            self._require_method(method, "POST")
            return self._admin_support_reply(int(match.group(1)))
        match = re.fullmatch(r"/api/admin/support/(\d+)/read", path)
        if match:
            self._require_method(method, "POST")
            return self._admin_support_read(int(match.group(1)))
        match = re.fullmatch(r"/api/admin/support/(\d+)/typing", path)
        if match:
            self._require_method(method, "POST")
            return self._admin_support_typing(int(match.group(1)))

        match = re.fullmatch(r"/api/admin/deposits/(\d+)/review", path)
        if match:
            self._require_method(method, "POST")
            return self._admin_deposit_review(int(match.group(1)))

        if path == "/api/admin/wires":
            self._require_method(method, "GET")
            return self._admin_wires()
        match = re.fullmatch(r"/api/admin/wires/(\d+)", path)
        if match:
            self._require_method(method, "POST")
            return self._admin_wire_decide(int(match.group(1)))

        if path == "/api/admin/card-requests":
            self._require_method(method, "GET")
            return self._admin_card_requests()
        match = re.fullmatch(r"/api/admin/card-requests/(\d+)", path)
        if match:
            self._require_method(method, "POST")
            return self._admin_card_request_decide(int(match.group(1)))

        if path == "/api/admin/loans":
            self._require_method(method, "GET")
            return self._admin_loans()
        match = re.fullmatch(r"/api/admin/loans/(\d+)", path)
        if match:
            self._require_method(method, "POST")
            return self._admin_loan_decide(int(match.group(1)))

        if path == "/api/admin/money-requests":
            self._require_method(method, "GET")
            return self._admin_money_requests()
        match = re.fullmatch(r"/api/admin/money-requests/(\d+)", path)
        if match:
            self._require_method(method, "POST")
            return self._admin_money_request_decide(int(match.group(1)))

        if path == "/api/admin/overview":
            self._require_method(method, "GET")
            return self._admin_overview()
        if path == "/api/admin/customers":
            if method == "GET":
                return self._admin_customers(query)
            if method == "POST":
                return self._admin_customer_create()
            raise ApiError(405, "Method not allowed.")
        if path == "/api/admin/accounts":
            if method == "GET":
                return self._admin_accounts(query)
            if method == "POST":
                return self._admin_account_create()
            raise ApiError(405, "Method not allowed.")
        if path == "/api/admin/transactions":
            if method == "GET":
                return self._admin_transactions(query)
            if method == "POST":
                return self._admin_transaction_create()
            raise ApiError(405, "Method not allowed.")
        if path == "/api/admin/audit":
            self._require_method(method, "GET")
            return self._admin_audit()

        match = re.fullmatch(r"/api/admin/customers/(\d+)", path)
        if match:
            customer_id = int(match.group(1))
            if method == "GET":
                return self._admin_customer_detail(customer_id)
            if method == "PATCH":
                return self._admin_customer_update(customer_id)
            raise ApiError(405, "Method not allowed.")

        match = re.fullmatch(r"/api/admin/customers/(\d+)/reset-password", path)
        if match:
            self._require_method(method, "POST")
            return self._admin_customer_reset(int(match.group(1)))

        match = re.fullmatch(r"/api/admin/customers/(\d+)/avatar", path)
        if match:
            self._require_method(method, "GET")
            return self._admin_customer_avatar(int(match.group(1)))

        match = re.fullmatch(r"/api/admin/accounts/(\d+)", path)
        if match:
            if method == "PATCH":
                return self._admin_account_update(int(match.group(1)))
            raise ApiError(405, "Method not allowed.")

        match = re.fullmatch(r"/api/admin/accounts/(\d+)/status", path)
        if match:
            self._require_method(method, "POST")
            return self._admin_account_status(int(match.group(1)))

        match = re.fullmatch(r"/api/admin/accounts/(\d+)/adjust", path)
        if match:
            self._require_method(method, "POST")
            return self._admin_account_adjust(int(match.group(1)))

        match = re.fullmatch(r"/api/admin/transactions/(\d+)", path)
        if match:
            txn_id = int(match.group(1))
            if method == "PATCH":
                return self._admin_transaction_update(txn_id)
            if method == "DELETE":
                return self._admin_transaction_delete(txn_id)
            raise ApiError(405, "Method not allowed.")

        raise ApiError(404, "Not found.")

    # ------------------------------------------------------------------- auth

    def _throttle_key(self, email: str) -> str:
        return f"{self.client_address[0]}:{email}"

    def _throttle_check(self, key: str) -> None:
        now = time.time()
        with LOGIN_LOCK:
            attempts = [stamp for stamp in LOGIN_FAILURES.get(key, []) if now - stamp < 600]
            LOGIN_FAILURES[key] = attempts
            if len(attempts) >= 5:
                raise ApiError(429, "Too many sign-in attempts. Try again in a few minutes.")

    def _throttle_fail(self, key: str) -> None:
        with LOGIN_LOCK:
            LOGIN_FAILURES.setdefault(key, []).append(time.time())

    def _throttle_clear(self, key: str) -> None:
        with LOGIN_LOCK:
            LOGIN_FAILURES.pop(key, None)

    def _login(self) -> None:
        data = self._read_json()
        email = clean_email(data.get("email"), required=True)
        password = data.get("password")
        if not isinstance(password, str) or not password:
            raise ApiError(400, "Enter your password.")

        key = self._throttle_key(email)
        self._throttle_check(key)

        with self.app.db() as conn:
            user = conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
            if not user or not verify_password(password, user["password_hash"]):
                self._throttle_fail(key)
                raise ApiError(401, "Email or password is incorrect.")
            if user["status"] != "active":
                raise ApiError(403, "This account is suspended. Contact support.")
            self._throttle_clear(key)
            token = self._start_session(conn, user["id"])
            conn.execute(
                "INSERT INTO login_events (user_id, ip, occurred_at) VALUES (?, ?, ?)",
                (user["id"], self.client_address[0], store.iso_now()),
            )
            conn.execute(
                "UPDATE users SET last_login_at = ? WHERE id = ?",
                (store.iso_now(), user["id"]),
            )
            conn.commit()
            user = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()

        self._json(
            200,
            {
                "ok": True,
                "user": user_json(user),
                "redirect": "/admin" if user["role"] == "admin" else "/",
            },
            cookie=self._session_cookie(token),
        )

    def _register(self) -> None:
        data = self._read_json()
        name = clean_text(data.get("name"), "Full name", 80, required=True)
        email = clean_email(data.get("email"))
        phone = clean_text(data.get("phone"), "Phone", 40)
        language = clean_language(data.get("language"))
        password = data.get("password")
        if not isinstance(password, str) or not password:
            raise ApiError(400, "Enter a password.")
        problem = validate_password(password)
        if problem:
            raise ApiError(400, problem)

        username = email.split("@")[0][:60]
        with self.app.db() as conn, conn:
            existing = conn.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone()
            if existing:
                raise ApiError(409, "An account already exists for that email. Sign in instead.")
            user_id = conn.execute(
                "INSERT INTO users (name, email, phone, role, status, password_hash, "
                "must_change_password, language, created_at) "
                "VALUES (?, ?, ?, 'customer', 'active', ?, 0, ?, ?)",
                (name, email, phone, hash_password(password), language, store.iso_now()),
            ).lastrowid
            for category, limit in store.DEFAULT_BUDGETS.items():
                conn.execute(
                    "INSERT INTO budgets (user_id, category, limit_cents) VALUES (?, ?, ?)",
                    (user_id, category, limit),
                )
            store.notify(
                conn,
                user_id,
                "Welcome to Futurebank",
                "Your online banking profile is ready. Your accounts will appear here once they are opened.",
                "account",
            )
            store.audit(conn, user_id, "registered", "user", user_id, f"{name} · {email}")
            token = self._start_session(conn, user_id)
            user = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()

        self._json(
            201,
            {
                "ok": True,
                "username": username,
                "user": user_json(user),
                "redirect": "/",
            },
            cookie=self._session_cookie(token),
        )

    def _setup_admin(self) -> None:
        if self._admin_exists():
            raise ApiError(409, "An administrator account already exists. Sign in instead.")
        data = self._read_json()
        name = clean_text(data.get("name"), "Full name", 80, required=True)
        email = clean_email(data.get("email"))
        phone = clean_text(data.get("phone"), "Phone", 40)
        password = data.get("password")
        if not isinstance(password, str) or not password:
            raise ApiError(400, "Enter a password.")
        problem = validate_password(password)
        if problem:
            raise ApiError(400, problem)

        with self.app.db() as conn, conn:
            if conn.execute("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1").fetchone():
                raise ApiError(409, "An administrator account already exists. Sign in instead.")
            user_id = conn.execute(
                "INSERT INTO users (name, email, phone, role, status, password_hash, "
                "must_change_password, created_at) VALUES (?, ?, ?, 'admin', 'active', ?, 0, ?)",
                (name, email, phone, hash_password(password), store.iso_now()),
            ).lastrowid
            store.audit(
                conn, user_id, "created administrator", "user", user_id, f"{name} · {email}"
            )
            token = self._start_session(conn, user_id)
            user = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()

        self._json(
            201,
            {"ok": True, "user": user_json(user), "redirect": "/admin"},
            cookie=self._session_cookie(token),
        )

    def _logout(self) -> None:
        token = self._cookie_value(SESSION_COOKIE)
        if token:
            with self.app.db() as conn, conn:
                conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_digest(token),))
        self._json(200, {"ok": True}, cookie=self._clear_cookie())

    def _me(self) -> None:
        user = self._require_user()
        self._json(200, {"user": user_json(user)})

    def _change_password(self) -> None:
        user = self._require_user()
        data = self._read_json()
        current = data.get("currentPassword")
        new = data.get("newPassword")
        if not isinstance(current, str) or not current:
            raise ApiError(400, "Enter your current password.")
        if not isinstance(new, str):
            raise ApiError(400, "Enter a new password.")
        problem = validate_password(new)
        if problem:
            raise ApiError(400, problem)
        if current == new:
            raise ApiError(400, "Choose a different password.")
        if not verify_password(current, user["password_hash"]):
            raise ApiError(400, "Your current password is not correct.")

        with self.app.db() as conn, conn:
            conn.execute(
                "UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?",
                (hash_password(new), user["id"]),
            )
            token = self._cookie_value(SESSION_COOKIE)
            if token:
                conn.execute(
                    "DELETE FROM sessions WHERE user_id = ? AND token_hash != ?",
                    (user["id"], token_digest(token)),
                )
            store.audit(conn, user["id"], "changed password", "user", user["id"], "")
        self._json(200, {"ok": True})

    # --------------------------------------------------------------- customer

    def _customer_overview(self) -> None:
        user = self._require_user("customer")
        with self.app.db() as conn:
            # Post any scheduled payments that are already due before reading the ledger.
            if store.run_due_payments(conn, user["id"]):
                conn.commit()
                user = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()

            accounts = conn.execute(
                "SELECT * FROM accounts WHERE user_id = ? AND status != 'closed' ORDER BY id",
                (user["id"],),
            ).fetchall()
            wires = conn.execute(
                "SELECT w.*, a.name AS account_name, a.last4 AS account_last4 "
                "FROM wire_requests w JOIN accounts a ON a.id = w.account_id "
                "WHERE w.user_id = ? ORDER BY w.created_at DESC, w.id DESC LIMIT 20",
                (user["id"],),
            ).fetchall()
            beneficiaries = conn.execute(
                "SELECT * FROM wire_beneficiaries WHERE user_id = ? ORDER BY name, id",
                (user["id"],),
            ).fetchall()
            card_request = conn.execute(
                "SELECT * FROM card_requests WHERE user_id = ? ORDER BY id DESC LIMIT 1",
                (user["id"],),
            ).fetchone()
            loans = conn.execute(
                "SELECT l.*, a.name AS account_name, a.last4 AS account_last4 "
                "FROM loans l JOIN accounts a ON a.id = l.account_id "
                "WHERE l.user_id = ? ORDER BY l.created_at DESC, l.id DESC",
                (user["id"],),
            ).fetchall()
            txns = conn.execute(
                "SELECT t.*, a.name AS account_name, a.last4 AS account_last4 "
                "FROM transactions t JOIN accounts a ON a.id = t.account_id "
                "WHERE a.user_id = ? AND a.status != 'closed' "
                "ORDER BY t.occurred_at DESC, t.id DESC",
                (user["id"],),
            ).fetchall()
            payees = conn.execute(
                "SELECT * FROM payees WHERE user_id = ? ORDER BY name", (user["id"],)
            ).fetchall()
            scheduled = conn.execute(
                "SELECT * FROM scheduled_payments WHERE user_id = ? ORDER BY next_date", (user["id"],)
            ).fetchall()
            notifications = conn.execute(
                "SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 50",
                (user["id"],),
            ).fetchall()
            support = conn.execute(
                "SELECT * FROM support_messages WHERE user_id = ? ORDER BY created_at DESC, id DESC",
                (user["id"],),
            ).fetchall()
            support_replies = conn.execute(
                "SELECT r.* FROM support_replies r JOIN support_messages s ON s.id = r.ticket_id "
                "WHERE s.user_id = ? ORDER BY r.id",
                (user["id"],),
            ).fetchall()
            replies_by_ticket = {}
            for reply in support_replies:
                replies_by_ticket.setdefault(reply["ticket_id"], []).append(reply)
            deposits = conn.execute(
                "SELECT d.*, a.name AS account_name, a.last4 AS account_last4 "
                "FROM deposits d JOIN accounts a ON a.id = d.account_id "
                "WHERE d.user_id = ? ORDER BY d.created_at DESC, d.id DESC",
                (user["id"],),
            ).fetchall()
            external = conn.execute(
                "SELECT * FROM external_accounts WHERE user_id = ? ORDER BY id", (user["id"],)
            ).fetchall()
            budgets = conn.execute(
                "SELECT * FROM budgets WHERE user_id = ? ORDER BY category", (user["id"],)
            ).fetchall()
            redemptions = conn.execute(
                "SELECT * FROM redemptions WHERE user_id = ? ORDER BY created_at DESC, id DESC",
                (user["id"],),
            ).fetchall()
            recipients = conn.execute(
                "SELECT * FROM recent_recipients WHERE user_id = ? ORDER BY last_sent_at DESC LIMIT 8",
                (user["id"],),
            ).fetchall()
            activations = {
                row["offer_key"]
                for row in conn.execute(
                    "SELECT offer_key FROM offer_activations WHERE user_id = ?", (user["id"],)
                )
            }
            login_events = conn.execute(
                "SELECT * FROM login_events WHERE user_id = ? ORDER BY occurred_at DESC, id DESC LIMIT 20",
                (user["id"],),
            ).fetchall()
            current_hash = None
            token = self._cookie_value(SESSION_COOKIE)
            if token:
                current_hash = token_digest(token)
            sessions = conn.execute(
                "SELECT * FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC",
                (user["id"], store.iso_now()),
            ).fetchall()

            start = store.iso(store.month_start(store.utc_now()))
            spend_rows = conn.execute(
                "SELECT t.category, SUM(-t.amount_cents) AS spent FROM transactions t "
                "JOIN accounts a ON a.id = t.account_id "
                "WHERE a.user_id = ? AND a.status != 'closed' AND t.amount_cents < 0 "
                "AND t.status = 'completed' AND t.occurred_at >= ? "
                "GROUP BY t.category ORDER BY spent DESC",
                (user["id"], start),
            ).fetchall()

            account_ids = {row["id"] for row in accounts}
            total = sum(row["balance_cents"] for row in accounts)
            spendable = sum(
                row["balance_cents"]
                for row in accounts
                if row["type"] != "card" and row["status"] == "active"
            )
            held_by_account = {}
            for txn in txns:
                if txn["status"] == "pending" and txn["amount_cents"] < 0:
                    held_by_account[txn["account_id"]] = (
                        held_by_account.get(txn["account_id"], 0) - txn["amount_cents"]
                    )
            account_payloads = []
            for row in accounts:
                payload = account_json(row)
                held = max(0, held_by_account.get(row["id"], 0))
                payload["heldCents"] = held
                payload["availableCents"] = row["balance_cents"] - held
                account_payloads.append(payload)
            holds = conn.execute(
                "SELECT COALESCE(SUM(-t.amount_cents), 0) AS held FROM transactions t "
                "JOIN accounts a ON a.id = t.account_id "
                "WHERE a.user_id = ? AND t.status = 'pending' AND t.amount_cents < 0 "
                "AND a.status != 'closed'",
                (user["id"],),
            ).fetchone()["held"]
            holds = max(0, holds)

        offers = []
        for offer in store.OFFERS:
            offers.append({**offer, "activated": offer["key"] in activations})

        support_payloads = []
        support_unread_total = 0
        for row in support:
            payload = support_json(row, replies_by_ticket.get(row["id"], []))
            payload["unread"] = support_unread(row, payload, "customer")
            support_unread_total += payload["unread"]
            support_payloads.append(payload)
        support_online = self._support_agent_online()

        self._json(
            200,
            {
                "user": user_json(user),
                "accounts": account_payloads,
                "transactions": [txn_json(row) for row in txns],
                "totals": {
                    "totalCents": total,
                    "availableCents": max(0, spendable - holds),
                    "holdCents": holds,
                    "accountCount": len(account_ids),
                },
                "payees": [payee_json(row) for row in payees],
                "scheduled": [scheduled_json(row) for row in scheduled],
                "wires": [wire_json(row) for row in wires],
                "beneficiaries": [beneficiary_json(row) for row in beneficiaries],
                "cardRequest": card_request_json(card_request) if card_request else None,
                "loans": [loan_json(row) for row in loans],
                "notifications": [notification_json(row) for row in notifications],
                "support": support_payloads,
                "supportOnline": support_online,
                "supportUnread": support_unread_total,
                "deposits": [deposit_json(row) for row in deposits],
                "externalAccounts": [external_json(row) for row in external],
                "budgets": [budget_json(row) for row in budgets],
                "redemptions": [redemption_json(row) for row in redemptions],
                "recentRecipients": [
                    {"id": row["id"], "name": row["name"], "email": row["email"], "lastSentAt": row["last_sent_at"]}
                    for row in recipients
                ],
                "offers": offers,
                "loginEvents": [login_json(row) for row in login_events],
                "sessions": [session_json(row, current_hash) for row in sessions],
                "spending": {
                    "monthStart": start,
                    "totalCents": sum(row["spent"] for row in spend_rows),
                    "categories": [
                        {"category": row["category"], "spentCents": row["spent"]} for row in spend_rows
                    ],
                },
            },
        )

    def _check_pin(self, user: sqlite3.Row, data: dict) -> None:
        with self.app.db() as conn, conn:
            current = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
            if not current["pin_hash"]:
                raise ApiError(403, "Set up your transaction PIN before moving money.")
            pin = str(data.get("pin") or "").strip()
            if not re.fullmatch(r"\d{4}", pin):
                raise ApiError(400, "Enter your 4-digit transaction PIN.")
            locked = current["pin_locked_until"]
            if locked and locked > store.iso_now():
                raise ApiError(423, "Too many incorrect PIN attempts. Try again in a few minutes.")
            if not verify_password(pin, current["pin_hash"]):
                failures = int(current["pin_failed"] or 0) + 1
                if failures >= 5:
                    until = store.iso(store.utc_now() + timedelta(minutes=15))
                    conn.execute(
                        "UPDATE users SET pin_failed = 0, pin_locked_until = ? WHERE id = ?",
                        (until, current["id"]),
                    )
                    raise ApiError(423, "Too many incorrect PIN attempts. Try again in 15 minutes.")
                conn.execute(
                    "UPDATE users SET pin_failed = ? WHERE id = ?", (failures, current["id"])
                )
                raise ApiError(401, "Incorrect PIN.")
            conn.execute(
                "UPDATE users SET pin_failed = 0, pin_locked_until = NULL WHERE id = ?",
                (current["id"],),
            )

    def _customer_pin_status(self) -> None:
        user = self._require_user("customer")
        self._json(200, {
            "set": bool(user["pin_hash"]),
            "lockedUntil": user["pin_locked_until"],
        })

    def _customer_pin_set(self) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        pin = str(data.get("pin") or "").strip()
        if not re.fullmatch(r"\d{4}", pin):
            raise ApiError(400, "Choose a 4-digit transaction PIN.")
        if pin in ("0000", "1111", "1234", "4321"):
            raise ApiError(400, "Choose a PIN that is harder to guess.")
        password = str(data.get("password") or "")
        if not verify_password(password, user["password_hash"]):
            raise ApiError(403, "Enter your sign-in password to set the PIN.")
        with self.app.db() as conn, conn:
            conn.execute(
                "UPDATE users SET pin_hash = ?, pin_failed = 0, pin_locked_until = NULL WHERE id = ?",
                (hash_password(pin), user["id"]),
            )
            store.audit(conn, user["id"], "set transaction PIN", "user", user["id"], "")
        self._json(200, {"ok": True, "set": True})

    def _customer_transfer(self) -> None:
        user = self._require_user("customer")
        if user["must_change_password"]:
            raise ApiError(403, "Change your temporary password before moving money.")
        data = self._read_json()
        from_id = clean_int(data.get("fromId"), "Source account", 1)
        to_id = clean_int(data.get("toId"), "Destination account", 1)
        amount = clean_int(data.get("amountCents"), "Amount", 1, 100_000_000)
        if from_id == to_id:
            raise ApiError(400, "Choose two different accounts.")

        with self.app.db() as conn, conn:
            rows = conn.execute(
                "SELECT * FROM accounts WHERE id IN (?, ?) AND user_id = ?",
                (from_id, to_id, user["id"]),
            ).fetchall()
            accounts = {row["id"]: row for row in rows}
            source = accounts.get(from_id)
            target = accounts.get(to_id)
            if not source or not target:
                raise ApiError(404, "Account not found.")
            for account in (source, target):
                if account["status"] == "frozen":
                    raise ApiError(400, f"{account['name']} is frozen.")
                if account["status"] == "closed":
                    raise ApiError(400, f"{account['name']} is closed.")
                if account["type"] == "card":
                    raise ApiError(400, "Transfers are only available between cash accounts.")
            self._check_pin(user, data)
            if store.available_cents(conn, source["id"]) < amount:
                raise ApiError(400, "That is more than the available balance.")

            now = store.iso_now()
            description = f"Transfer to {target['name']}"
            txn_id, reference = store.create_pending_transaction(
                conn, source["id"], description, "Transfer", -amount,
                created_by=user["id"], occurred_at=now,
            )
            store.create_money_request(
                conn,
                user_id=user["id"],
                kind="transfer",
                account_id=source["id"],
                to_account_id=target["id"],
                amount_cents=amount,
                description=description,
                category="Transfer",
                counterparty=target["name"],
                transaction_id=txn_id,
                reference=reference,
                created_at=now,
            )

        self._json(200, {"ok": True})

    def _customer_payment(self) -> None:
        user = self._require_user("customer")
        if user["must_change_password"]:
            raise ApiError(403, "Change your temporary password before moving money.")
        data = self._read_json()
        account_id = clean_int(data.get("accountId"), "Account", 1)
        amount = clean_int(data.get("amountCents"), "Amount", 1, 100_000_000)
        kind = data.get("kind")
        if kind not in ("send", "pay"):
            raise ApiError(400, "Choose a payment type.")
        counterparty = clean_text(data.get("counterparty"), "Recipient", 80, required=True)
        note = clean_text(data.get("note"), "Note", 120)

        with self.app.db() as conn, conn:
            account = conn.execute(
                "SELECT * FROM accounts WHERE id = ? AND user_id = ?",
                (account_id, user["id"]),
            ).fetchone()
            if not account:
                raise ApiError(404, "Account not found.")
            if account["status"] != "active":
                raise ApiError(400, f"{account['name']} is {account['status']}.")
            if account["type"] == "card":
                raise ApiError(400, "Choose a checking or savings account.")
            self._check_pin(user, data)
            if store.available_cents(conn, account["id"]) < amount:
                raise ApiError(400, "That is more than the available balance.")

            now = store.iso_now()
            description = f"{'Sent to' if kind == 'send' else 'Payment to'} {counterparty}"
            if note:
                description = f"{description} — {note}"
            category = "Transfers" if kind == "send" else "Bills"
            txn_id, reference = store.create_pending_transaction(
                conn, account["id"], description, category, -amount,
                counterparty=counterparty, created_by=user["id"], occurred_at=now,
            )
            store.create_money_request(
                conn,
                user_id=user["id"],
                kind="payment",
                account_id=account["id"],
                amount_cents=amount,
                description=description,
                category=category,
                counterparty=counterparty,
                note=note,
                transaction_id=txn_id,
                reference=reference,
                created_at=now,
            )

        self._json(200, {"ok": True})

    # ------------------------------------------------------- customer features

    def _customer_profile(self) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        name = clean_text(data.get("name", user["name"]), "Name", 80, required=True)
        phone = clean_text(data.get("phone", user["phone"]), "Phone", 40)
        address = clean_text(data.get("addressLine", user["address_line"]), "Street address", 120)
        city = clean_text(data.get("city", user["city"]), "City", 60)
        state = clean_text(data.get("state", user["state"]), "State", 40)
        zip_code = clean_text(data.get("zip", user["zip"]), "ZIP code", 12)
        with self.app.db() as conn, conn:
            conn.execute(
                "UPDATE users SET name = ?, phone = ?, address_line = ?, city = ?, state = ?, zip = ? "
                "WHERE id = ?",
                (name, phone, address, city, state, zip_code, user["id"]),
            )
            store.audit(conn, user["id"], "updated profile", "user", user["id"], name)
            updated = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
        self._json(200, {"user": user_json(updated)})

    def _customer_avatar_get(self) -> None:
        user = self._require_user("customer")
        with self.app.db() as conn:
            row = conn.execute(
                "SELECT avatar, avatar_mime FROM users WHERE id = ?", (user["id"],)
            ).fetchone()
        if not row or not row["avatar"]:
            raise ApiError(404, "No profile photo.")
        self._image(bytes(row["avatar"]), row["avatar_mime"] or "image/jpeg")

    def _customer_avatar_set(self) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        mime, raw = decode_avatar(data.get("dataUrl"))
        with self.app.db() as conn, conn:
            conn.execute(
                "UPDATE users SET avatar = ?, avatar_mime = ?, avatar_updated_at = ? WHERE id = ?",
                (raw, mime, store.iso_now(), user["id"]),
            )
            store.audit(conn, user["id"], "updated profile photo", "user", user["id"])
            updated = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
        self._json(200, {"user": user_json(updated)})

    def _customer_avatar_delete(self) -> None:
        user = self._require_user("customer")
        with self.app.db() as conn, conn:
            conn.execute(
                "UPDATE users SET avatar = NULL, avatar_mime = '', avatar_updated_at = NULL WHERE id = ?",
                (user["id"],),
            )
            store.audit(conn, user["id"], "removed profile photo", "user", user["id"])
            updated = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
        self._json(200, {"user": user_json(updated)})

    def _customer_preferences(self) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        hide = data.get("hideBalances")
        alerts = data.get("activityAlerts")
        goal = data.get("savingsGoalCents", user["savings_goal_cents"])
        if hide is not None and not isinstance(hide, bool):
            raise ApiError(400, "hideBalances must be true or false.")
        if alerts is not None and not isinstance(alerts, bool):
            raise ApiError(400, "activityAlerts must be true or false.")
        goal = clean_int(goal, "Savings goal", 0, 100_000_000)
        language = clean_language(data.get("language"), user["language"])
        with self.app.db() as conn, conn:
            conn.execute(
                "UPDATE users SET hide_balances = ?, activity_alerts = ?, savings_goal_cents = ?, "
                "language = ? WHERE id = ?",
                (
                    int(hide if hide is not None else bool(user["hide_balances"])),
                    int(alerts if alerts is not None else bool(user["activity_alerts"])),
                    goal,
                    language,
                    user["id"],
                ),
            )
            updated = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
        self._json(200, {"user": user_json(updated)})

    def _customer_send(self) -> None:
        user = self._require_user("customer")
        if user["must_change_password"]:
            raise ApiError(403, "Change your temporary password before moving money.")
        data = self._read_json()
        account_id = clean_int(data.get("accountId"), "Account", 1)
        amount = clean_int(data.get("amountCents"), "Amount", 1, 100_000_000)
        email = clean_email(data.get("email"), required=True)
        note = clean_text(data.get("note"), "Note", 120)
        if email == user["email"].lower():
            raise ApiError(400, "Choose another Futurebank customer.")

        with self.app.db() as conn, conn:
            recipient = conn.execute(
                "SELECT * FROM users WHERE email = ? AND role = 'customer'", (email,)
            ).fetchone()
            if not recipient:
                raise ApiError(404, "No Futurebank customer uses that email address.")
            if recipient["status"] != "active":
                raise ApiError(400, "That customer cannot receive money right now.")
            source = conn.execute(
                "SELECT * FROM accounts WHERE id = ? AND user_id = ?", (account_id, user["id"])
            ).fetchone()
            if not source:
                raise ApiError(404, "Account not found.")
            if source["status"] != "active" or source["type"] == "card":
                raise ApiError(400, "Choose an active checking or savings account.")
            self._check_pin(user, data)
            if store.available_cents(conn, source["id"]) < amount:
                raise ApiError(400, "That is more than the available balance.")
            target = conn.execute(
                "SELECT * FROM accounts WHERE user_id = ? AND status = 'active' AND type != 'card' ORDER BY id",
                (recipient["id"],),
            ).fetchone()
            if not target:
                raise ApiError(400, "That customer has no account that can receive money.")

            now = store.iso_now()
            description = f"Sent to {recipient['name']}" + (f" — {note}" if note else "")
            txn_id, reference = store.create_pending_transaction(
                conn, source["id"], description, "Transfers", -amount,
                counterparty=recipient["name"], created_by=user["id"], occurred_at=now,
            )
            store.create_money_request(
                conn,
                user_id=user["id"],
                kind="send",
                account_id=source["id"],
                to_account_id=target["id"],
                recipient_user_id=recipient["id"],
                amount_cents=amount,
                description=description,
                category="Transfers",
                counterparty=recipient["name"],
                note=note,
                transaction_id=txn_id,
                reference=reference,
                created_at=now,
            )
            conn.execute(
                "DELETE FROM recent_recipients WHERE user_id = ? AND email = ?", (user["id"], recipient["email"])
            )
            conn.execute(
                "INSERT INTO recent_recipients (user_id, name, email, last_sent_at) VALUES (?, ?, ?, ?)",
                (user["id"], recipient["name"], recipient["email"], now),
            )
            store.audit(
                conn, user["id"], "submitted money transfer", "user", recipient["id"],
                f"{user['email']} → {recipient['email']} · {amount} cents",
            )
        self._json(200, {"ok": True})

    def _customer_payees(self) -> None:
        user = self._require_user("customer")
        with self.app.db() as conn:
            rows = conn.execute(
                "SELECT * FROM payees WHERE user_id = ? ORDER BY name", (user["id"],)
            ).fetchall()
        self._json(200, {"payees": [payee_json(row) for row in rows]})

    def _customer_payee_create(self) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        name = clean_text(data.get("name"), "Payee name", 80, required=True)
        category = clean_text(data.get("category") or "Bills", "Category", 40)
        ref = clean_text(data.get("accountRef"), "Account reference", 40)
        autopay = bool(data.get("autopay"))
        with self.app.db() as conn, conn:
            payee_id = conn.execute(
                "INSERT INTO payees (user_id, name, category, account_ref, autopay, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (user["id"], name, category, ref, int(autopay), store.iso_now()),
            ).lastrowid
            row = conn.execute("SELECT * FROM payees WHERE id = ?", (payee_id,)).fetchone()
        self._json(201, {"payee": payee_json(row)})

    def _customer_payee_update(self, payee_id: int) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        with self.app.db() as conn, conn:
            row = conn.execute(
                "SELECT * FROM payees WHERE id = ? AND user_id = ?", (payee_id, user["id"])
            ).fetchone()
            if not row:
                raise ApiError(404, "Payee not found.")
            name = clean_text(data.get("name", row["name"]), "Payee name", 80, required=True)
            category = clean_text(data.get("category", row["category"]), "Category", 40)
            ref = clean_text(data.get("accountRef", row["account_ref"]), "Account reference", 40)
            autopay = bool(data.get("autopay", bool(row["autopay"])))
            conn.execute(
                "UPDATE payees SET name = ?, category = ?, account_ref = ?, autopay = ? WHERE id = ?",
                (name, category, ref, int(autopay), payee_id),
            )
            conn.execute(
                "UPDATE scheduled_payments SET payee_name = ? WHERE payee_id = ? AND user_id = ?",
                (name, payee_id, user["id"]),
            )
            updated = conn.execute("SELECT * FROM payees WHERE id = ?", (payee_id,)).fetchone()
        self._json(200, {"payee": payee_json(updated)})

    def _customer_payee_delete(self, payee_id: int) -> None:
        user = self._require_user("customer")
        with self.app.db() as conn, conn:
            row = conn.execute(
                "SELECT * FROM payees WHERE id = ? AND user_id = ?", (payee_id, user["id"])
            ).fetchone()
            if not row:
                raise ApiError(404, "Payee not found.")
            conn.execute("DELETE FROM scheduled_payments WHERE payee_id = ? AND user_id = ?", (payee_id, user["id"]))
            conn.execute("DELETE FROM payees WHERE id = ?", (payee_id,))
        self._json(200, {"ok": True})

    def _customer_scheduled_create(self) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        account_id = clean_int(data.get("accountId"), "Account", 1)
        amount = clean_int(data.get("amountCents"), "Amount", 1, 100_000_000)
        cadence = data.get("cadence") or "once"
        if cadence not in ("once", "monthly"):
            raise ApiError(400, "Choose one time or monthly.")
        next_date = clean_iso(data.get("nextDate"))
        payee_id = data.get("payeeId")
        with self.app.db() as conn, conn:
            account = conn.execute(
                "SELECT * FROM accounts WHERE id = ? AND user_id = ?", (account_id, user["id"])
            ).fetchone()
            if not account:
                raise ApiError(404, "Account not found.")
            if account["status"] != "active" or account["type"] == "card":
                raise ApiError(400, "Choose an active checking or savings account.")
            self._check_pin(user, data)
            payee_name = clean_text(data.get("payeeName"), "Payee", 80)
            if payee_id not in (None, ""):
                payee_id = clean_int(payee_id, "Payee", 1)
                payee = conn.execute(
                    "SELECT * FROM payees WHERE id = ? AND user_id = ?", (payee_id, user["id"])
                ).fetchone()
                if not payee:
                    raise ApiError(404, "Payee not found.")
                payee_name = payee["name"]
            if not payee_name:
                raise ApiError(400, "Choose or enter a payee.")
            scheduled_id = conn.execute(
                "INSERT INTO scheduled_payments (user_id, account_id, payee_id, payee_name, amount_cents, "
                "next_date, cadence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (user["id"], account_id, payee_id or None, payee_name, amount, next_date, cadence, store.iso_now()),
            ).lastrowid
            row = conn.execute("SELECT * FROM scheduled_payments WHERE id = ?", (scheduled_id,)).fetchone()
        self._json(201, {"scheduled": scheduled_json(row)})

    def _customer_scheduled_delete(self, scheduled_id: int) -> None:
        user = self._require_user("customer")
        with self.app.db() as conn, conn:
            row = conn.execute(
                "SELECT * FROM scheduled_payments WHERE id = ? AND user_id = ?", (scheduled_id, user["id"])
            ).fetchone()
            if not row:
                raise ApiError(404, "Scheduled payment not found.")
            conn.execute("DELETE FROM scheduled_payments WHERE id = ?", (scheduled_id,))
        self._json(200, {"ok": True})

    def _customer_notifications_read(self) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        notification_id = data.get("id")
        with self.app.db() as conn, conn:
            if notification_id in (None, ""):
                conn.execute(
                    "UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL",
                    (store.iso_now(), user["id"]),
                )
            else:
                notification_id = clean_int(notification_id, "Notification", 1)
                conn.execute(
                    "UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ?",
                    (store.iso_now(), notification_id, user["id"]),
                )
        self._json(200, {"ok": True})

    def _customer_support_create(self) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        subject = clean_text(data.get("subject"), "Subject", 100, required=True)
        body = clean_text(data.get("body"), "Message", 2000, required=True)
        with self.app.db() as conn, conn:
            message_id = conn.execute(
                "INSERT INTO support_messages (user_id, subject, body, status, created_at) "
                "VALUES (?, ?, ?, 'open', ?)",
                (user["id"], subject, body, support_now()),
            ).lastrowid
            store.notify(
                conn, user["id"], "Support request received",
                f"We received \"{subject}\" and our support team will reply here.", "support",
            )
            row = conn.execute("SELECT * FROM support_messages WHERE id = ?", (message_id,)).fetchone()
        self._json(201, {"ticket": support_json(row)})

    def _customer_support_reply(self, ticket_id: int) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        body = clean_text(data.get("body"), "Message", 2000, required=True)
        with self.app.db() as conn, conn:
            row = conn.execute(
                "SELECT * FROM support_messages WHERE id = ? AND user_id = ?",
                (ticket_id, user["id"]),
            ).fetchone()
            if not row:
                raise ApiError(404, "Ticket not found.")
            now = support_now()
            conn.execute(
                "INSERT INTO support_replies (ticket_id, author, author_id, body, created_at) "
                "VALUES (?, 'customer', ?, ?, ?)",
                (ticket_id, user["id"], body, now),
            )
            support_apply_read(conn, ticket_id, "customer", data.get("through"))
            conn.execute(
                "UPDATE support_messages SET status = 'open' WHERE id = ?", (ticket_id,)
            )
            store.audit(conn, user["id"], "replied to support", "support", ticket_id, row["subject"])
            row = conn.execute("SELECT * FROM support_messages WHERE id = ?", (ticket_id,)).fetchone()
            replies = conn.execute(
                "SELECT * FROM support_replies WHERE ticket_id = ? ORDER BY id", (ticket_id,)
            ).fetchall()
        self._json(201, {"ticket": support_json(row, replies)})

    def _customer_support_list(self) -> None:
        user = self._require_user("customer")
        with self.app.db() as conn:
            rows = conn.execute(
                "SELECT * FROM support_messages WHERE user_id = ? "
                "ORDER BY CASE status WHEN 'closed' THEN 1 ELSE 0 END, created_at DESC, id DESC",
                (user["id"],),
            ).fetchall()
            replies = conn.execute(
                "SELECT r.* FROM support_replies r JOIN support_messages s ON s.id = r.ticket_id "
                "WHERE s.user_id = ? ORDER BY r.id",
                (user["id"],),
            ).fetchall()
        replies_by_ticket = {}
        for reply in replies:
            replies_by_ticket.setdefault(reply["ticket_id"], []).append(reply)
        tickets = []
        unread = 0
        for row in rows:
            payload = support_json(row, replies_by_ticket.get(row["id"], []))
            payload["unread"] = support_unread(row, payload, "customer")
            unread += payload["unread"]
            tickets.append(payload)
        self._json(
            200,
            {"tickets": tickets, "online": self._support_agent_online(), "unread": unread},
        )

    def _customer_support_read(self, ticket_id: int) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        with self.app.db() as conn, conn:
            row = conn.execute(
                "SELECT id FROM support_messages WHERE id = ? AND user_id = ?",
                (ticket_id, user["id"]),
            ).fetchone()
            if not row:
                raise ApiError(404, "Ticket not found.")
            marker = support_apply_read(conn, ticket_id, "customer", data.get("through"))
        self._json(200, {"ok": True, "readAt": marker})

    def _customer_support_typing(self, ticket_id: int) -> None:
        user = self._require_user("customer")
        with self.app.db() as conn:
            row = conn.execute(
                "SELECT id FROM support_messages WHERE id = ? AND user_id = ?",
                (ticket_id, user["id"]),
            ).fetchone()
        if not row:
            raise ApiError(404, "Ticket not found.")
        mark_typing(ticket_id, "customer")
        self._json(200, {"ok": True})

    def _customer_deposit_create(self) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        account_id = clean_int(data.get("accountId"), "Account", 1)
        amount = clean_int(data.get("amountCents"), "Amount", 100, 10_000_000)
        check_number = clean_text(data.get("checkNumber"), "Check number", 20)
        with self.app.db() as conn, conn:
            account = conn.execute(
                "SELECT * FROM accounts WHERE id = ? AND user_id = ?", (account_id, user["id"])
            ).fetchone()
            if not account:
                raise ApiError(404, "Account not found.")
            if account["status"] != "active" or account["type"] == "card":
                raise ApiError(400, "Choose an active checking or savings account.")
            self._check_pin(user, data)
            deposit_id = conn.execute(
                "INSERT INTO deposits (user_id, account_id, amount_cents, check_number, status, created_at) "
                "VALUES (?, ?, ?, ?, 'pending', ?)",
                (user["id"], account_id, amount, check_number, store.iso_now()),
            ).lastrowid
            store.notify(
                conn, user["id"], "Deposit submitted",
                f"Your {amount / 100:,.2f} deposit to {account['name']} is pending.", "deposit",
            )
            row = conn.execute(
                "SELECT d.*, a.name AS account_name, a.last4 AS account_last4 FROM deposits d "
                "JOIN accounts a ON a.id = d.account_id WHERE d.id = ?",
                (deposit_id,),
            ).fetchone()
        self._json(201, {"deposit": deposit_json(row)})

    def _customer_external_create(self) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        bank_name = clean_text(data.get("bankName"), "Bank name", 80, required=True)
        last4 = clean_last4(data.get("accountLast4"))
        nickname = clean_text(data.get("nickname"), "Nickname", 60)
        with self.app.db() as conn, conn:
            external_id = conn.execute(
                "INSERT INTO external_accounts (user_id, bank_name, account_last4, nickname, created_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (user["id"], bank_name, last4, nickname, store.iso_now()),
            ).lastrowid
            row = conn.execute("SELECT * FROM external_accounts WHERE id = ?", (external_id,)).fetchone()
        self._json(201, {"externalAccount": external_json(row)})

    def _customer_external_delete(self, external_id: int) -> None:
        user = self._require_user("customer")
        with self.app.db() as conn, conn:
            row = conn.execute(
                "SELECT * FROM external_accounts WHERE id = ? AND user_id = ?", (external_id, user["id"])
            ).fetchone()
            if not row:
                raise ApiError(404, "Linked account not found.")
            conn.execute("DELETE FROM external_accounts WHERE id = ?", (external_id,))
        self._json(200, {"ok": True})

    def _customer_external_transfer(self) -> None:
        user = self._require_user("customer")
        if user["must_change_password"]:
            raise ApiError(403, "Change your temporary password before moving money.")
        data = self._read_json()
        external_id = clean_int(data.get("externalId"), "Linked account", 1)
        account_id = clean_int(data.get("accountId"), "Account", 1)
        amount = clean_int(data.get("amountCents"), "Amount", 100, 10_000_000)
        with self.app.db() as conn, conn:
            external = conn.execute(
                "SELECT * FROM external_accounts WHERE id = ? AND user_id = ?", (external_id, user["id"])
            ).fetchone()
            if not external:
                raise ApiError(404, "Linked account not found.")
            source = conn.execute(
                "SELECT * FROM accounts WHERE id = ? AND user_id = ?", (account_id, user["id"])
            ).fetchone()
            if not source:
                raise ApiError(404, "Account not found.")
            if source["status"] != "active" or source["type"] == "card":
                raise ApiError(400, "Choose an active checking or savings account.")
            self._check_pin(user, data)
            if store.available_cents(conn, source["id"]) < amount:
                raise ApiError(400, "That is more than the available balance.")
            now = store.iso_now()
            description = f"Transfer to {external['bank_name']} ••{external['account_last4']}"
            counterparty = f"{external['bank_name']} ••{external['account_last4']}"
            txn_id, reference = store.create_pending_transaction(
                conn, source["id"], description, "Transfers", -amount,
                counterparty=counterparty, created_by=user["id"], occurred_at=now,
            )
            store.create_money_request(
                conn,
                user_id=user["id"],
                kind="external",
                account_id=source["id"],
                external_account_id=external["id"],
                amount_cents=amount,
                description=description,
                category="Transfers",
                counterparty=counterparty,
                transaction_id=txn_id,
                reference=reference,
                created_at=now,
            )
        self._json(200, {"ok": True})

    def _customer_budget_save(self) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        category = clean_text(data.get("category"), "Category", 40, required=True)
        limit = clean_int(data.get("limitCents"), "Monthly limit", 0, 100_000_000)
        with self.app.db() as conn, conn:
            if limit == 0:
                conn.execute(
                    "DELETE FROM budgets WHERE user_id = ? AND category = ?", (user["id"], category)
                )
            else:
                conn.execute(
                    "INSERT INTO budgets (user_id, category, limit_cents) VALUES (?, ?, ?) "
                    "ON CONFLICT(user_id, category) DO UPDATE SET limit_cents = excluded.limit_cents",
                    (user["id"], category, limit),
                )
        self._json(200, {"ok": True})

    def _customer_budget_delete(self, category: str) -> None:
        user = self._require_user("customer")
        with self.app.db() as conn, conn:
            conn.execute(
                "DELETE FROM budgets WHERE user_id = ? AND category = ?", (user["id"], category)
            )
        self._json(200, {"ok": True})

    def _customer_offer_toggle(self, offer_key: str) -> None:
        user = self._require_user("customer")
        if offer_key not in {offer["key"] for offer in store.OFFERS}:
            raise ApiError(404, "Offer not found.")
        with self.app.db() as conn, conn:
            existing = conn.execute(
                "SELECT 1 FROM offer_activations WHERE user_id = ? AND offer_key = ?",
                (user["id"], offer_key),
            ).fetchone()
            if existing:
                conn.execute(
                    "DELETE FROM offer_activations WHERE user_id = ? AND offer_key = ?",
                    (user["id"], offer_key),
                )
                activated = False
            else:
                conn.execute(
                    "INSERT INTO offer_activations (user_id, offer_key, activated_at) VALUES (?, ?, ?)",
                    (user["id"], offer_key, store.iso_now()),
                )
                activated = True
        self._json(200, {"ok": True, "activated": activated})

    def _customer_card_lock(self, account_id: int) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        locked = data.get("locked")
        if not isinstance(locked, bool):
            raise ApiError(400, "locked must be true or false.")
        with self.app.db() as conn, conn:
            account = conn.execute(
                "SELECT * FROM accounts WHERE id = ? AND user_id = ?", (account_id, user["id"])
            ).fetchone()
            if not account:
                raise ApiError(404, "Account not found.")
            if account["type"] != "card":
                raise ApiError(400, "Only a card can be locked.")
            if account["status"] == "closed":
                raise ApiError(400, "This card is closed.")
            status = "frozen" if locked else "active"
            conn.execute(
                "UPDATE accounts SET status = ?, updated_at = ? WHERE id = ?",
                (status, store.iso_now(), account_id),
            )
            store.notify(
                conn, user["id"], "Card locked" if locked else "Card unlocked",
                f"{account['name']} ••{account['last4']} is now {'locked' if locked else 'ready to use'}.",
                "card",
            )
        self._json(200, {"ok": True, "locked": locked})

    def _customer_wire_create(self) -> None:
        user = self._require_user("customer")
        if user["must_change_password"]:
            raise ApiError(403, "Change your temporary password before sending a transfer.")
        data = self._read_json()
        account_id = clean_int(data.get("accountId"), "Account", 1)
        recipient = clean_text(data.get("recipientName"), "Recipient name", 80, required=True)
        bank = clean_text(data.get("bankName"), "Bank name", 80, required=True)
        account_type = data.get("accountType") or "checking"
        if account_type not in ("checking", "savings"):
            raise ApiError(400, "Choose a checking or savings destination.")
        address = clean_text(data.get("recipientAddress"), "Recipient address", 160)
        routing = re.sub(r"\D", "", clean_text(data.get("routingNumber"), "Routing number", 20, required=True))
        if len(routing) != 9:
            raise ApiError(400, "Enter a 9-digit routing number.")
        number = re.sub(r"\D", "", clean_text(data.get("accountNumber"), "Account number", 30, required=True))
        if not 4 <= len(number) <= 17:
            raise ApiError(400, "Enter an account number between 4 and 17 digits.")
        swift = clean_text(data.get("swiftCode"), "SWIFT or BIC", 20)
        purpose = clean_text(data.get("purpose") or data.get("memo"), "Purpose", 120)
        amount = clean_int(data.get("amountCents"), "Amount", 100, 10_000_000)
        beneficiary_id = data.get("beneficiaryId")
        if beneficiary_id in (None, ""):
            beneficiary_id = None
        else:
            beneficiary_id = clean_int(beneficiary_id, "Recipient", 1)
        save_beneficiary = bool(data.get("saveBeneficiary"))

        with self.app.db() as conn, conn:
            account = conn.execute(
                "SELECT * FROM accounts WHERE id = ? AND user_id = ?", (account_id, user["id"])
            ).fetchone()
            if not account:
                raise ApiError(404, "Account not found.")
            if account["status"] != "active" or account["type"] == "card":
                raise ApiError(400, "Choose an active checking or savings account.")
            self._check_pin(user, data)
            if store.available_cents(conn, account["id"]) < amount:
                raise ApiError(400, "That is more than the available balance.")
            if beneficiary_id is not None:
                owned = conn.execute(
                    "SELECT 1 FROM wire_beneficiaries WHERE id = ? AND user_id = ?",
                    (beneficiary_id, user["id"]),
                ).fetchone()
                if not owned:
                    raise ApiError(404, "Recipient not found.")
            elif save_beneficiary:
                beneficiary_id = conn.execute(
                    "INSERT INTO wire_beneficiaries (user_id, name, bank_name, account_type, address, "
                    "routing_number, account_number, account_last4, swift_code, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        user["id"], recipient, bank, account_type, address, routing, number,
                        number[-4:], swift, store.iso_now(),
                    ),
                ).lastrowid
            now = store.iso_now()
            description = f"Wire to {recipient} · {bank} ••{number[-4:]}"
            txn_id, _ = store.create_pending_transaction(
                conn, account_id, description, "Transfers", -amount,
                counterparty=recipient, created_by=user["id"], occurred_at=now,
            )
            wire_id = conn.execute(
                "INSERT INTO wire_requests (user_id, account_id, recipient_name, bank_name, "
                "account_type, recipient_address, routing_number, account_number, account_last4, "
                "swift_code, amount_cents, memo, purpose, beneficiary_id, transaction_id, status, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
                (
                    user["id"], account_id, recipient, bank, account_type, address, routing, number,
                    number[-4:], swift, amount, purpose, purpose, beneficiary_id, txn_id, now,
                ),
            ).lastrowid
            store.notify(
                conn, user["id"], "Transfer submitted",
                f"{amount / 100:,.2f} to {recipient} is pending.",
                "wire",
            )
            store.audit(
                conn, user["id"], "submitted transfer", "wire", wire_id,
                f"{recipient} · {bank} ••{number[-4:]} · {amount / 100:,.2f}",
            )
            row = conn.execute(
                "SELECT w.*, a.name AS account_name, a.last4 AS account_last4 "
                "FROM wire_requests w JOIN accounts a ON a.id = w.account_id WHERE w.id = ?",
                (wire_id,),
            ).fetchone()
        self._json(201, {"wire": wire_json(row)})

    def _customer_wire_cancel(self, wire_id: int) -> None:
        user = self._require_user("customer")
        with self.app.db() as conn, conn:
            row = conn.execute(
                "SELECT * FROM wire_requests WHERE id = ? AND user_id = ?", (wire_id, user["id"])
            ).fetchone()
            if not row:
                raise ApiError(404, "Wire not found.")
            if row["status"] != "pending":
                raise ApiError(400, "This wire can no longer be cancelled.")
            delete_hold_transaction(conn, row["transaction_id"])
            conn.execute(
                "UPDATE wire_requests SET status = 'cancelled', decided_at = ? WHERE id = ?",
                (store.iso_now(), wire_id),
            )
            store.notify(
                conn, user["id"], "Wire transfer cancelled",
                f"Your {row['amount_cents'] / 100:,.2f} wire to {row['recipient_name']} was cancelled.",
                "wire",
            )
            store.audit(conn, user["id"], "cancelled wire", "wire", wire_id, row["recipient_name"])
        self._json(200, {"ok": True})

    def _customer_beneficiaries(self) -> None:
        user = self._require_user("customer")
        with self.app.db() as conn:
            rows = conn.execute(
                "SELECT * FROM wire_beneficiaries WHERE user_id = ? ORDER BY name, id",
                (user["id"],),
            ).fetchall()
        self._json(200, {"beneficiaries": [beneficiary_json(row) for row in rows]})

    def _customer_beneficiary_create(self) -> None:
        user = self._require_user("customer")
        if user["must_change_password"]:
            raise ApiError(403, "Choose your own password before saving a recipient.")
        data = self._read_json()
        name = clean_text(data.get("name") or data.get("recipientName"), "Recipient name", 80, required=True)
        bank = clean_text(data.get("bankName"), "Bank name", 80, required=True)
        account_type = data.get("accountType") or "checking"
        if account_type not in ("checking", "savings"):
            raise ApiError(400, "Choose a checking or savings account.")
        address = clean_text(data.get("address") or data.get("recipientAddress"), "Recipient address", 160)
        routing = re.sub(r"\D", "", clean_text(data.get("routingNumber"), "Routing number", 20, required=True))
        if len(routing) != 9:
            raise ApiError(400, "Enter a 9-digit routing number.")
        number = re.sub(r"\D", "", clean_text(data.get("accountNumber"), "Account number", 30, required=True))
        if not 4 <= len(number) <= 17:
            raise ApiError(400, "Enter an account number between 4 and 17 digits.")
        swift = clean_text(data.get("swiftCode"), "SWIFT or BIC", 20)

        with self.app.db() as conn, conn:
            duplicate = conn.execute(
                "SELECT id FROM wire_beneficiaries WHERE user_id = ? AND routing_number = ? "
                "AND account_number = ?",
                (user["id"], routing, number),
            ).fetchone()
            if duplicate:
                raise ApiError(400, "That recipient is already saved.")
            beneficiary_id = conn.execute(
                "INSERT INTO wire_beneficiaries (user_id, name, bank_name, account_type, address, "
                "routing_number, account_number, account_last4, swift_code, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (user["id"], name, bank, account_type, address, routing, number, number[-4:],
                 swift, store.iso_now()),
            ).lastrowid
            row = conn.execute(
                "SELECT * FROM wire_beneficiaries WHERE id = ?", (beneficiary_id,)
            ).fetchone()
            store.audit(
                conn, user["id"], "saved recipient", "beneficiary", beneficiary_id,
                f"{name} · {bank} ••{number[-4:]}",
            )
        self._json(201, {"beneficiary": beneficiary_json(row)})

    def _customer_beneficiary_delete(self, beneficiary_id: int) -> None:
        user = self._require_user("customer")
        with self.app.db() as conn, conn:
            row = conn.execute(
                "SELECT * FROM wire_beneficiaries WHERE id = ? AND user_id = ?",
                (beneficiary_id, user["id"]),
            ).fetchone()
            if not row:
                raise ApiError(404, "Recipient not found.")
            conn.execute("DELETE FROM wire_beneficiaries WHERE id = ?", (beneficiary_id,))
            conn.execute(
                "UPDATE wire_requests SET beneficiary_id = NULL WHERE beneficiary_id = ?",
                (beneficiary_id,),
            )
            store.audit(
                conn, user["id"], "removed recipient", "beneficiary", beneficiary_id, row["name"]
            )
        self._json(200, {"ok": True})

    def _customer_card_request_create(self) -> None:
        user = self._require_user("customer")
        if user["must_change_password"]:
            raise ApiError(403, "Choose your own password before requesting a card.")
        data = self._read_json()
        brand = clean_card_brand(data.get("cardBrand") or "visa")
        cardholder = clean_text(data.get("cardholderName"), "Cardholder name", 80) or user["name"]

        with self.app.db() as conn, conn:
            existing = conn.execute(
                "SELECT 1 FROM accounts WHERE user_id = ? AND type = 'card' AND status != 'closed'",
                (user["id"],),
            ).fetchone()
            if existing:
                raise ApiError(400, "You already have a card.")
            waiting = conn.execute(
                "SELECT 1 FROM card_requests WHERE user_id = ? AND status = 'pending'",
                (user["id"],),
            ).fetchone()
            if waiting:
                raise ApiError(409, "You already have a card request in progress.")
            funded = conn.execute(
                "SELECT 1 FROM accounts WHERE user_id = ? AND type != 'card' AND status = 'active'",
                (user["id"],),
            ).fetchone()
            if not funded:
                raise ApiError(400, "A card can be requested once an account is open.")
            now = store.iso_now()
            request_id = conn.execute(
                "INSERT INTO card_requests (user_id, brand, cardholder_name, status, created_at) "
                "VALUES (?, ?, ?, 'pending', ?)",
                (user["id"], brand, cardholder, now),
            ).lastrowid
            store.notify(
                conn, user["id"], "Card request received",
                f"We received your request for a {CARD_BRAND_NAMES.get(brand, 'new')} card. "
                "It will appear here once it is ready.",
                "card",
            )
            store.audit(
                conn, user["id"], "requested card", "card_request", request_id,
                f"{cardholder} · {brand}",
            )
            row = conn.execute("SELECT * FROM card_requests WHERE id = ?", (request_id,)).fetchone()
        self._json(201, {"cardRequest": card_request_json(row)})

    def _customer_card_request_cancel(self, request_id: int) -> None:
        user = self._require_user("customer")
        with self.app.db() as conn, conn:
            row = conn.execute(
                "SELECT * FROM card_requests WHERE id = ? AND user_id = ?", (request_id, user["id"])
            ).fetchone()
            if not row:
                raise ApiError(404, "Card request not found.")
            if row["status"] != "pending":
                raise ApiError(400, "This card request can no longer be cancelled.")
            conn.execute(
                "UPDATE card_requests SET status = 'cancelled', decided_at = ? WHERE id = ?",
                (store.iso_now(), request_id),
            )
            store.audit(conn, user["id"], "cancelled card request", "card_request", request_id, "")
        self._json(200, {"ok": True})

    def _customer_loan_create(self) -> None:
        user = self._require_user("customer")
        if user["must_change_password"]:
            raise ApiError(403, "Change your temporary password before requesting money.")
        data = self._read_json()
        account_id = clean_int(data.get("accountId"), "Account", 1)
        amount = clean_int(data.get("amountCents"), "Amount", 10_000, 5_000_000)
        term = clean_int(data.get("termMonths"), "Term", 6, 36)
        if term not in (6, 12, 24, 36):
            raise ApiError(400, "Choose a 6, 12, 24 or 36 month term.")
        purpose = clean_text(data.get("purpose"), "Purpose", 120, required=True)
        with self.app.db() as conn, conn:
            account = conn.execute(
                "SELECT * FROM accounts WHERE id = ? AND user_id = ?", (account_id, user["id"])
            ).fetchone()
            if not account:
                raise ApiError(404, "Account not found.")
            if account["status"] != "active" or account["type"] == "card":
                raise ApiError(400, "Choose an active checking or savings account.")
            waiting = conn.execute(
                "SELECT 1 FROM loans WHERE user_id = ? AND status = 'pending'", (user["id"],)
            ).fetchone()
            if waiting:
                raise ApiError(409, "You already have a loan request in progress.")
            monthly = (amount + term - 1) // term
            now = store.iso_now()
            loan_id = conn.execute(
                "INSERT INTO loans (user_id, account_id, principal_cents, balance_cents, term_months, "
                "monthly_payment_cents, purpose, status, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
                (user["id"], account_id, amount, amount, term, monthly, purpose, now),
            ).lastrowid
            store.notify(
                conn, user["id"], "Loan request received",
                f"Your request for {amount / 100:,.2f} is pending.",
                "loan",
            )
            store.audit(
                conn, user["id"], "requested loan", "loan", loan_id,
                f"{amount / 100:,.2f} · {term} months",
            )
            row = conn.execute(
                "SELECT l.*, a.name AS account_name, a.last4 AS account_last4 "
                "FROM loans l JOIN accounts a ON a.id = l.account_id WHERE l.id = ?",
                (loan_id,),
            ).fetchone()
        self._json(201, {"loan": loan_json(row)})

    def _customer_loan_cancel(self, loan_id: int) -> None:
        user = self._require_user("customer")
        with self.app.db() as conn, conn:
            row = conn.execute(
                "SELECT * FROM loans WHERE id = ? AND user_id = ?", (loan_id, user["id"])
            ).fetchone()
            if not row:
                raise ApiError(404, "Loan request not found.")
            if row["status"] != "pending":
                raise ApiError(400, "This loan request can no longer be cancelled.")
            conn.execute(
                "UPDATE loans SET status = 'cancelled' WHERE id = ?", (loan_id,)
            )
            store.notify(
                conn, user["id"], "Loan request cancelled",
                f"Your request for {row['principal_cents'] / 100:,.2f} was cancelled.",
                "loan",
            )
            store.audit(conn, user["id"], "cancelled loan request", "loan", loan_id, "")
        self._json(200, {"ok": True})

    def _customer_loan_repay(self, loan_id: int) -> None:
        user = self._require_user("customer")
        if user["must_change_password"]:
            raise ApiError(403, "Change your temporary password before moving money.")
        data = self._read_json()
        with self.app.db() as conn, conn:
            loan = conn.execute(
                "SELECT * FROM loans WHERE id = ? AND user_id = ?", (loan_id, user["id"])
            ).fetchone()
            if not loan:
                raise ApiError(404, "Loan not found.")
            if loan["status"] != "approved":
                raise ApiError(400, "This loan is not open for payments.")
            account = conn.execute(
                "SELECT * FROM accounts WHERE id = ? AND user_id = ?",
                (loan["account_id"], user["id"]),
            ).fetchone()
            if not account:
                raise ApiError(404, "Account not found.")
            if account["status"] != "active" or account["type"] == "card":
                raise ApiError(400, "Choose an active checking or savings account.")
            requested = data.get("amountCents")
            amount = loan["monthly_payment_cents"] if requested in (None, "") else clean_int(
                requested, "Amount", 1, 100_000_000
            )
            pending_total = conn.execute(
                "SELECT COALESCE(SUM(amount_cents), 0) AS total FROM money_requests "
                "WHERE loan_id = ? AND kind = 'loan_repay' AND status = 'pending'",
                (loan_id,),
            ).fetchone()["total"]
            remaining_available = max(0, loan["balance_cents"] - pending_total)
            if remaining_available <= 0:
                raise ApiError(400, "A loan payment for this balance is already pending.")
            amount = min(amount, remaining_available)
            if amount <= 0:
                raise ApiError(400, "This loan is already repaid.")
            self._check_pin(user, data)
            if store.available_cents(conn, account["id"]) < amount:
                raise ApiError(400, "That is more than the available balance.")
            now = store.iso_now()
            description = "Loan payment"
            txn_id, reference = store.create_pending_transaction(
                conn, account["id"], description, "Loans", -amount,
                counterparty="Futurebank loan", created_by=user["id"], occurred_at=now,
            )
            store.create_money_request(
                conn,
                user_id=user["id"],
                kind="loan_repay",
                account_id=account["id"],
                loan_id=loan_id,
                amount_cents=amount,
                description=description,
                category="Loans",
                counterparty="Futurebank loan",
                transaction_id=txn_id,
                reference=reference,
                created_at=now,
            )
            store.audit(
                conn, user["id"], "submitted loan payment", "loan", loan_id, f"{amount / 100:,.2f}"
            )
            row = conn.execute(
                "SELECT l.*, a.name AS account_name, a.last4 AS account_last4 "
                "FROM loans l JOIN accounts a ON a.id = l.account_id WHERE l.id = ?",
                (loan_id,),
            ).fetchone()
        self._json(200, {"loan": loan_json(row), "amountCents": amount})

    def _customer_statement(self, query: dict) -> None:
        user = self._require_user("customer")
        account_id = query.get("accountId", "")
        if not account_id.isdigit():
            raise ApiError(400, "Choose an account.")
        with self.app.db() as conn:
            account = conn.execute(
                "SELECT * FROM accounts WHERE id = ? AND user_id = ?", (int(account_id), user["id"])
            ).fetchone()
            if not account:
                raise ApiError(404, "Account not found.")
            params: list = [account["id"]]
            clauses = ["account_id = ?"]
            if query.get("from"):
                clauses.append("occurred_at >= ?")
                params.append(clean_iso(query["from"], "Start date"))
            if query.get("to"):
                clauses.append("occurred_at <= ?")
                params.append(clean_iso(query["to"], "End date"))
            rows = conn.execute(
                f"SELECT * FROM transactions WHERE {' AND '.join(clauses)} ORDER BY occurred_at", params
            ).fetchall()

        buffer = io.StringIO()
        writer = csv.writer(buffer)
        writer.writerow(["Date", "Description", "Category", "Amount (USD)", "Status", "Reference"])
        for row in rows:
            writer.writerow([
                row["occurred_at"][:10],
                row["description"],
                row["category"],
                f"{row['amount_cents'] / 100:.2f}",
                row["status"],
                row["reference"],
            ])
        pretty = re.sub(r"[^A-Za-z0-9]+", "-", account["name"]).strip("-").lower() or "account"
        filename = f"futurebank-{pretty}-{store.iso_now()[:10]}.csv"
        self._download(filename, buffer.getvalue())

    def _customer_session_revoke(self) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        session_id = clean_text(data.get("id"), "Session", 64, required=True)
        if len(session_id) < 8:
            raise ApiError(400, "Session not found.")
        token = self._cookie_value(SESSION_COOKIE)
        current_hash = token_digest(token) if token else ""
        with self.app.db() as conn, conn:
            matches = conn.execute(
                "SELECT token_hash FROM sessions WHERE user_id = ? AND token_hash LIKE ?",
                (user["id"], f"{session_id}%"),
            ).fetchall()
            if not matches:
                raise ApiError(404, "Session not found.")
            if any(row["token_hash"] == current_hash for row in matches):
                raise ApiError(400, "That is your current session. Use Sign out to end it.")
            conn.execute(
                "DELETE FROM sessions WHERE user_id = ? AND token_hash LIKE ?",
                (user["id"], f"{session_id}%"),
            )
        self._json(200, {"ok": True})

    def _customer_redeem(self) -> None:
        user = self._require_user("customer")
        data = self._read_json()
        points = clean_int(data.get("points"), "Points", 500, 10_000_000)
        if points > user["reward_points"]:
            raise ApiError(400, "That is more than your points balance.")
        account_id = clean_int(data.get("accountId"), "Account", 1)
        amount = points * 100 // 80
        with self.app.db() as conn, conn:
            account = conn.execute(
                "SELECT * FROM accounts WHERE id = ? AND user_id = ?", (account_id, user["id"])
            ).fetchone()
            if not account:
                raise ApiError(404, "Account not found.")
            if account["status"] != "active" or account["type"] == "card":
                raise ApiError(400, "Choose an active checking or savings account.")
            self._check_pin(user, data)
            now = store.iso_now()
            conn.execute(
                "UPDATE users SET reward_points = reward_points - ? WHERE id = ?", (points, user["id"])
            )
            txn_id, reference = store.create_pending_transaction(
                conn, account["id"], "Rewards cash back", "Rewards", amount,
                created_by=user["id"], occurred_at=now,
            )
            store.create_money_request(
                conn,
                user_id=user["id"],
                kind="rewards",
                account_id=account["id"],
                amount_cents=amount,
                points=points,
                description="Rewards cash back",
                category="Rewards",
                counterparty="Futurebank Rewards",
                transaction_id=txn_id,
                reference=reference,
                created_at=now,
            )
        self._json(200, {"ok": True, "amountCents": amount})

    def _admin_wires(self) -> None:
        self._require_user("admin")
        with self.app.db() as conn:
            rows = conn.execute(
                "SELECT w.*, u.name AS owner_name, u.email AS owner_email, "
                "a.name AS account_name, a.last4 AS account_last4 "
                "FROM wire_requests w "
                "JOIN users u ON u.id = w.user_id "
                "JOIN accounts a ON a.id = w.account_id "
                "ORDER BY CASE w.status WHEN 'pending' THEN 0 ELSE 1 END, "
                "w.created_at DESC, w.id DESC"
            ).fetchall()
        self._json(200, {"wires": [wire_json(row, full=True) for row in rows]})

    def _admin_wire_decide(self, wire_id: int) -> None:
        admin = self._require_user("admin")
        data = self._read_json()
        action = data.get("action")
        if action not in ("approve", "decline"):
            raise ApiError(400, "Choose approve or decline.")
        with self.app.db() as conn, conn:
            row = conn.execute("SELECT * FROM wire_requests WHERE id = ?", (wire_id,)).fetchone()
            if not row:
                raise ApiError(404, "Wire not found.")
            if row["status"] != "pending":
                raise ApiError(400, "This wire has already been decided.")
            now = store.iso_now()
            hold_txn_id = row["transaction_id"] if "transaction_id" in row.keys() else None
            if action == "decline":
                delete_hold_transaction(conn, hold_txn_id)
                conn.execute(
                    "UPDATE wire_requests SET status = 'declined', decided_at = ?, decided_by = ? "
                    "WHERE id = ?",
                    (now, admin["id"], wire_id),
                )
                store.notify(
                    conn, row["user_id"], "Wire transfer not completed",
                    f"{row['amount_cents'] / 100:,.2f} to {row['recipient_name']} was not sent.",
                    "wire",
                )
                store.audit(
                    conn, admin["id"], "declined wire", "wire", wire_id,
                    f"{row['recipient_name']} · {row['amount_cents'] / 100:,.2f}",
                )
            else:
                account = conn.execute(
                    "SELECT * FROM accounts WHERE id = ?", (row["account_id"],)
                ).fetchone()
                if not account:
                    raise ApiError(404, "Account not found.")
                if account["status"] != "active" or account["type"] == "card":
                    raise ApiError(400, "The account is not available for this wire.")
                if account["balance_cents"] < row["amount_cents"]:
                    raise ApiError(400, "The account does not have enough money for this wire.")
                conn.execute(
                    "UPDATE accounts SET balance_cents = balance_cents - ?, updated_at = ? WHERE id = ?",
                    (row["amount_cents"], now, account["id"]),
                )
                description = (
                    f"Wire to {row['recipient_name']} · {row['bank_name']} ••{row['account_last4']}"
                )[:100]
                complete_hold_transaction(
                    conn,
                    hold_txn_id,
                    account_id=account["id"],
                    description=description,
                    category="Transfers",
                    amount_cents=-row["amount_cents"],
                    counterparty=row["recipient_name"],
                    created_by=admin["id"],
                    now=now,
                )
                conn.execute(
                    "UPDATE wire_requests SET status = 'sent', decided_at = ?, decided_by = ? WHERE id = ?",
                    (now, admin["id"], wire_id),
                )
                store.notify(
                    conn, row["user_id"], "Wire transfer sent",
                    f"{row['amount_cents'] / 100:,.2f} was sent to {row['recipient_name']} "
                    f"at {row['bank_name']}.",
                    "wire",
                )
                store.audit(
                    conn, admin["id"], "sent wire", "wire", wire_id,
                    f"{row['recipient_name']} · {row['bank_name']} ••{row['account_last4']} · "
                    f"{row['amount_cents'] / 100:,.2f}",
                )
            updated = conn.execute(
                "SELECT w.*, u.name AS owner_name, u.email AS owner_email, "
                "a.name AS account_name, a.last4 AS account_last4 "
                "FROM wire_requests w JOIN users u ON u.id = w.user_id "
                "JOIN accounts a ON a.id = w.account_id WHERE w.id = ?",
                (wire_id,),
            ).fetchone()
        self._json(200, {"wire": wire_json(updated, full=True)})

    def _admin_card_requests(self) -> None:
        self._require_user("admin")
        with self.app.db() as conn:
            rows = conn.execute(
                "SELECT r.*, u.name AS owner_name, u.email AS owner_email, a.last4 AS account_last4 "
                "FROM card_requests r "
                "JOIN users u ON u.id = r.user_id "
                "LEFT JOIN accounts a ON a.id = r.account_id "
                "ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.id DESC"
            ).fetchall()
        self._json(200, {"cardRequests": [card_request_json(row) for row in rows]})

    def _admin_card_request_decide(self, request_id: int) -> None:
        admin = self._require_user("admin")
        data = self._read_json()
        action = data.get("action")
        if action not in ("approve", "decline"):
            raise ApiError(400, "Choose approve or decline.")
        with self.app.db() as conn, conn:
            row = conn.execute("SELECT * FROM card_requests WHERE id = ?", (request_id,)).fetchone()
            if not row:
                raise ApiError(404, "Card request not found.")
            if row["status"] != "pending":
                raise ApiError(400, "This card request has already been decided.")
            now = store.iso_now()
            if action == "decline":
                conn.execute(
                    "UPDATE card_requests SET status = 'declined', decided_at = ?, decided_by = ? "
                    "WHERE id = ?",
                    (now, admin["id"], request_id),
                )
                store.notify(
                    conn, row["user_id"], "Card request not completed",
                    "Your card request could not be completed. You can request one again later.",
                    "card",
                )
                store.audit(
                    conn, admin["id"], "declined card request", "card_request", request_id,
                    row["cardholder_name"],
                )
            else:
                existing = conn.execute(
                    "SELECT 1 FROM accounts WHERE user_id = ? AND type = 'card' AND status != 'closed'",
                    (row["user_id"],),
                ).fetchone()
                if existing:
                    raise ApiError(400, "This customer already has a card.")
                limit = clean_int(
                    data.get("creditLimitCents", 0), "Credit limit", 0, 9_000_000_000
                )
                account_id = create_card_account(
                    conn, row["user_id"], row["brand"] or "other",
                    row["cardholder_name"], limit,
                )
                conn.execute(
                    "UPDATE card_requests SET status = 'approved', account_id = ?, "
                    "decided_at = ?, decided_by = ? WHERE id = ?",
                    (account_id, now, admin["id"], request_id),
                )
                card = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
                store.notify(
                    conn, row["user_id"], "Your card is ready",
                    f"{card['name']} ••{card['last4']} is now in your account.",
                    "card",
                )
                store.audit(
                    conn, admin["id"], "approved card request", "card_request", request_id,
                    f"{row['cardholder_name']} · {card['name']} ••{card['last4']}",
                )
            updated = conn.execute(
                "SELECT r.*, u.name AS owner_name, u.email AS owner_email, a.last4 AS account_last4 "
                "FROM card_requests r JOIN users u ON u.id = r.user_id "
                "LEFT JOIN accounts a ON a.id = r.account_id WHERE r.id = ?",
                (request_id,),
            ).fetchone()
        self._json(200, {"cardRequest": card_request_json(updated)})

    def _admin_loans(self) -> None:
        self._require_user("admin")
        with self.app.db() as conn:
            rows = conn.execute(
                "SELECT l.*, u.name AS owner_name, u.email AS owner_email, "
                "a.name AS account_name, a.last4 AS account_last4 "
                "FROM loans l JOIN users u ON u.id = l.user_id "
                "JOIN accounts a ON a.id = l.account_id "
                "ORDER BY CASE l.status WHEN 'pending' THEN 0 ELSE 1 END, "
                "l.created_at DESC, l.id DESC"
            ).fetchall()
        self._json(200, {"loans": [loan_json(row) for row in rows]})

    def _admin_loan_decide(self, loan_id: int) -> None:
        admin = self._require_user("admin")
        data = self._read_json()
        action = data.get("action")
        if action not in ("approve", "decline"):
            raise ApiError(400, "Choose approve or decline.")
        with self.app.db() as conn, conn:
            row = conn.execute("SELECT * FROM loans WHERE id = ?", (loan_id,)).fetchone()
            if not row:
                raise ApiError(404, "Loan not found.")
            if row["status"] != "pending":
                raise ApiError(400, "This loan has already been decided.")
            now = store.iso_now()
            if action == "decline":
                conn.execute(
                    "UPDATE loans SET status = 'declined', decided_by = ? WHERE id = ?",
                    (admin["id"], loan_id),
                )
                store.notify(
                    conn, row["user_id"], "Loan request not completed",
                    f"Your request for {row['principal_cents'] / 100:,.2f} could not be completed.",
                    "loan",
                )
                store.audit(
                    conn, admin["id"], "declined loan", "loan", loan_id,
                    f"{row['principal_cents'] / 100:,.2f}",
                )
            else:
                account = conn.execute(
                    "SELECT * FROM accounts WHERE id = ?", (row["account_id"],)
                ).fetchone()
                if not account:
                    raise ApiError(404, "Account not found.")
                if account["status"] != "active" or account["type"] == "card":
                    raise ApiError(400, "The account is not available for this loan.")
                next_due = store.iso(store.utc_now() + timedelta(days=30))
                conn.execute(
                    "UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?",
                    (row["principal_cents"], now, account["id"]),
                )
                conn.execute(
                    "INSERT INTO transactions (account_id, description, category, amount_cents, status, "
                    "occurred_at, reference, counterparty, created_by, created_at) "
                    "VALUES (?, ?, 'Loans', ?, 'completed', ?, ?, ?, ?, ?)",
                    (
                        account["id"], "Loan proceeds", row["principal_cents"], now,
                        new_reference(), "Futurebank loan", admin["id"], now,
                    ),
                )
                conn.execute(
                    "UPDATE loans SET status = 'approved', balance_cents = principal_cents, "
                    "approved_at = ?, next_due_at = ?, decided_by = ? WHERE id = ?",
                    (now, next_due, admin["id"], loan_id),
                )
                store.notify(
                    conn, row["user_id"], "Loan funds added",
                    f"{row['principal_cents'] / 100:,.2f} was added to {account['name']}.",
                    "loan",
                )
                store.audit(
                    conn, admin["id"], "approved loan", "loan", loan_id,
                    f"{row['principal_cents'] / 100:,.2f} · {row['term_months']} months",
                )
            updated = conn.execute(
                "SELECT l.*, u.name AS owner_name, u.email AS owner_email, "
                "a.name AS account_name, a.last4 AS account_last4 "
                "FROM loans l JOIN users u ON u.id = l.user_id "
                "JOIN accounts a ON a.id = l.account_id WHERE l.id = ?",
                (loan_id,),
            ).fetchone()
        self._json(200, {"loan": loan_json(updated)})

    def _admin_money_requests(self) -> None:
        self._require_user("admin")
        with self.app.db() as conn:
            rows = conn.execute(
                MONEY_REQUEST_SELECT
                + "ORDER BY CASE m.status WHEN 'pending' THEN 0 ELSE 1 END, "
                "m.created_at DESC, m.id DESC LIMIT 300"
            ).fetchall()
        self._json(200, {"moneyRequests": [money_request_json(row) for row in rows]})

    def _admin_money_request_decide(self, request_id: int) -> None:
        admin = self._require_user("admin")
        data = self._read_json()
        action = data.get("action")
        if action not in ("approve", "decline"):
            raise ApiError(400, "Choose approve or decline.")
        kind_labels = {
            "transfer": "transfer",
            "payment": "payment",
            "send": "transfer",
            "external": "external transfer",
            "loan_repay": "loan payment",
            "scheduled": "scheduled payment",
            "rewards": "rewards redemption",
        }
        with self.app.db() as conn, conn:
            req = conn.execute(
                "SELECT * FROM money_requests WHERE id = ?", (request_id,)
            ).fetchone()
            if not req:
                raise ApiError(404, "Payment request not found.")
            if req["status"] != "pending":
                raise ApiError(400, "This request has already been decided.")
            owner = conn.execute(
                "SELECT * FROM users WHERE id = ?", (req["user_id"],)
            ).fetchone()
            if not owner:
                raise ApiError(404, "Customer not found.")
            kind = req["kind"]
            amount = req["amount_cents"]
            amount_label = f"{amount / 100:,.2f}"
            label = kind_labels.get(kind, kind)
            now = store.iso_now()
            notify_kind = {
                "transfer": "payment",
                "payment": "payment",
                "send": "payment",
                "external": "payment",
                "scheduled": "payment",
                "loan_repay": "loan",
                "rewards": "rewards",
            }.get(kind, "account")
            detail = f"{owner['email']} · {amount_label}"
            if kind == "rewards":
                detail += f" · {req['points']:,} points"

            if action == "decline":
                delete_hold_transaction(conn, req["transaction_id"])
                if kind == "rewards":
                    conn.execute(
                        "UPDATE users SET reward_points = reward_points + ? WHERE id = ?",
                        (req["points"], req["user_id"]),
                    )
                    title = "Rewards request not completed"
                    body = f"{req['points']:,} points were returned to your rewards balance."
                elif kind == "payment":
                    title = "Payment not completed"
                    body = (
                        f"Your payment of {amount_label} to {req['counterparty']} could not be completed. "
                        "No money left your account."
                    )
                elif kind == "scheduled":
                    title = "Scheduled payment not completed"
                    body = (
                        f"Your scheduled payment of {amount_label} to {req['counterparty']} could not be completed. "
                        "No money left your account."
                    )
                elif kind == "loan_repay":
                    title = "Loan payment not completed"
                    body = (
                        f"Your loan payment of {amount_label} could not be completed. "
                        "No money left your account."
                    )
                elif kind in ("transfer", "send", "external"):
                    recipient = req["counterparty"] if kind != "transfer" else ""
                    target_text = f" to {recipient}" if recipient else ""
                    title = "Transfer not completed"
                    body = (
                        f"Your transfer of {amount_label}{target_text} could not be completed. "
                        "No money left your account."
                    )
                else:
                    title = "Request not completed"
                    body = f"Your request for {amount_label} could not be completed."
                conn.execute(
                    "UPDATE money_requests SET status = 'declined', decided_at = ?, decided_by = ? "
                    "WHERE id = ?",
                    (now, admin["id"], request_id),
                )
                store.notify(conn, req["user_id"], title, body, notify_kind)
                store.audit(
                    conn, admin["id"], f"declined {label}", "money_request", request_id, detail
                )
            else:
                account = None
                if req["account_id"]:
                    account = conn.execute(
                        "SELECT * FROM accounts WHERE id = ?", (req["account_id"],)
                    ).fetchone()
                if not account:
                    raise ApiError(404, "Account not found.")
                if account["status"] != "active" or account["type"] == "card":
                    raise ApiError(400, "The account is not available for this request.")
                if kind != "rewards" and account["balance_cents"] < amount:
                    raise ApiError(400, "The account does not have enough money for this request.")

                if kind == "transfer":
                    target = conn.execute(
                        "SELECT * FROM accounts WHERE id = ?", (req["to_account_id"],)
                    ).fetchone()
                    if not target:
                        raise ApiError(404, "Destination account not found.")
                    if target["status"] != "active" or target["type"] == "card":
                        raise ApiError(400, "The destination account is not available.")
                elif kind == "send":
                    target = conn.execute(
                        "SELECT * FROM accounts WHERE id = ?", (req["to_account_id"],)
                    ).fetchone()
                    if not target:
                        raise ApiError(404, "Destination account not found.")
                    if target["status"] != "active" or target["type"] == "card":
                        raise ApiError(400, "The destination account is not available.")
                    recipient = conn.execute(
                        "SELECT * FROM users WHERE id = ?", (req["recipient_user_id"],)
                    ).fetchone()
                    if not recipient or recipient["status"] != "active":
                        raise ApiError(400, "The recipient is not available right now.")
                elif kind == "loan_repay":
                    loan = conn.execute(
                        "SELECT * FROM loans WHERE id = ?", (req["loan_id"],)
                    ).fetchone()
                    if not loan or loan["status"] != "approved":
                        raise ApiError(400, "This loan is no longer open for payments.")

                if kind == "rewards":
                    conn.execute(
                        "UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?",
                        (amount, now, account["id"]),
                    )
                else:
                    conn.execute(
                        "UPDATE accounts SET balance_cents = balance_cents - ?, updated_at = ? WHERE id = ?",
                        (amount, now, account["id"]),
                    )
                complete_hold_transaction(
                    conn,
                    req["transaction_id"],
                    account_id=account["id"],
                    description=req["description"] or f"{label.title()} request",
                    category=req["category"] or "General",
                    amount_cents=amount if kind == "rewards" else -amount,
                    counterparty=req["counterparty"],
                    created_by=req["user_id"],
                    now=now,
                )

                if kind == "transfer":
                    conn.execute(
                        "UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?",
                        (amount, now, target["id"]),
                    )
                    conn.execute(
                        "INSERT INTO transactions (account_id, description, category, amount_cents, status, "
                        "occurred_at, reference, created_by, created_at) VALUES (?, ?, 'Transfer', ?, 'completed', ?, ?, ?, ?)",
                        (
                            target["id"], f"Transfer from {account['name']}", amount, now,
                            new_reference(), owner["id"], now,
                        ),
                    )
                elif kind == "send":
                    conn.execute(
                        "UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?",
                        (amount, now, target["id"]),
                    )
                    conn.execute(
                        "INSERT INTO transactions (account_id, description, category, amount_cents, status, "
                        "occurred_at, reference, counterparty, created_by, created_at) "
                        "VALUES (?, ?, 'Transfers', ?, 'completed', ?, ?, ?, ?, ?)",
                        (
                            target["id"], f"Received from {owner['name']}", amount, now,
                            new_reference(), owner["name"], owner["id"], now,
                        ),
                    )
                    store.notify(
                        conn, recipient["id"], "Money received",
                        f"{owner['name']} sent {amount_label} to your {target['name']}.",
                        "payment",
                    )
                    if owner["activity_alerts"]:
                        store.notify(
                            conn, owner["id"], "Transfer sent",
                            f"{amount_label} sent to {recipient['name']} from {account['name']}.",
                            "payment",
                        )
                elif kind == "external":
                    store.notify(
                        conn, req["user_id"], "External transfer sent",
                        f"{amount_label} was sent to {req['counterparty']}.",
                        "payment",
                    )
                elif kind == "scheduled":
                    store.notify(
                        conn, req["user_id"], "Scheduled payment sent",
                        f"{amount_label} was paid to {req['counterparty']} from {account['name']}.",
                        "payment",
                    )
                elif kind == "loan_repay":
                    remaining = max(0, loan["balance_cents"] - amount)
                    if remaining <= 0:
                        conn.execute(
                            "UPDATE loans SET balance_cents = 0, status = 'repaid', next_due_at = NULL "
                            "WHERE id = ?",
                            (loan["id"],),
                        )
                        store.notify(
                            conn, req["user_id"], "Loan repaid",
                            f"You have repaid your {loan['principal_cents'] / 100:,.2f} loan in full.",
                            "loan",
                        )
                    else:
                        next_due = store.iso(store.utc_now() + timedelta(days=30))
                        conn.execute(
                            "UPDATE loans SET balance_cents = ?, next_due_at = ? WHERE id = ?",
                            (remaining, next_due, loan["id"]),
                        )
                        store.notify(
                            conn, req["user_id"], "Loan payment received",
                            f"{amount_label} was applied to your loan.",
                            "loan",
                        )
                elif kind == "rewards":
                    conn.execute(
                        "INSERT INTO redemptions (user_id, points, amount_cents, account_id, created_at) "
                        "VALUES (?, ?, ?, ?, ?)",
                        (req["user_id"], req["points"], amount, account["id"], now),
                    )
                    store.notify(
                        conn, req["user_id"], "Rewards redeemed",
                        f"{req['points']:,} points became {amount_label} in {account['name']}.",
                        "rewards",
                    )
                conn.execute(
                    "UPDATE money_requests SET status = 'completed', decided_at = ?, decided_by = ? "
                    "WHERE id = ?",
                    (now, admin["id"], request_id),
                )
                store.audit(
                    conn, admin["id"], f"approved {label}", "money_request", request_id, detail
                )

            updated = conn.execute(
                MONEY_REQUEST_SELECT + "WHERE m.id = ?", (request_id,)
            ).fetchone()
        self._json(200, {"moneyRequest": money_request_json(updated)})

    def _admin_overview(self) -> None:
        self._require_user("admin")
        with self.app.db() as conn:
            customers = conn.execute(
                "SELECT COUNT(*) FROM users WHERE role = 'customer'"
            ).fetchone()[0]
            active_customers = conn.execute(
                "SELECT COUNT(*) FROM users WHERE role = 'customer' AND status = 'active'"
            ).fetchone()[0]
            accounts = conn.execute(
                "SELECT COUNT(*) FROM accounts WHERE status != 'closed'"
            ).fetchone()[0]
            active_accounts = conn.execute(
                "SELECT COUNT(*) FROM accounts WHERE status = 'active'"
            ).fetchone()[0]
            frozen_accounts = conn.execute(
                "SELECT COUNT(*) FROM accounts WHERE status = 'frozen'"
            ).fetchone()[0]
            closed_accounts = conn.execute(
                "SELECT COUNT(*) FROM accounts WHERE status = 'closed'"
            ).fetchone()[0]
            pending = conn.execute(
                "SELECT COUNT(*) FROM transactions WHERE status = 'pending'"
            ).fetchone()[0]
            total_balance = conn.execute(
                "SELECT COALESCE(SUM(balance_cents), 0) FROM accounts WHERE status != 'closed'"
            ).fetchone()[0]
            pending_deposits = conn.execute(
                "SELECT COUNT(*) FROM deposits WHERE status = 'pending'"
            ).fetchone()[0]
            open_tickets = conn.execute(
                "SELECT COUNT(*) FROM support_messages WHERE status = 'open'"
            ).fetchone()[0]
            pending_wires = conn.execute(
                "SELECT COUNT(*) FROM wire_requests WHERE status = 'pending'"
            ).fetchone()[0]
            pending_card_requests = conn.execute(
                "SELECT COUNT(*) FROM card_requests WHERE status = 'pending'"
            ).fetchone()[0]
            pending_loans = conn.execute(
                "SELECT COUNT(*) FROM loans WHERE status = 'pending'"
            ).fetchone()[0]
            pending_money_requests = conn.execute(
                "SELECT COUNT(*) FROM money_requests WHERE status = 'pending'"
            ).fetchone()[0]
            recent_accounts = conn.execute(
                "SELECT a.*, u.name AS owner_name, u.email AS owner_email "
                "FROM accounts a JOIN users u ON u.id = a.user_id "
                "ORDER BY a.id DESC LIMIT 6"
            ).fetchall()
            recent_audit = conn.execute(
                "SELECT l.*, u.name AS actor_name FROM audit_log l "
                "LEFT JOIN users u ON u.id = l.actor_id "
                "ORDER BY l.created_at DESC, l.id DESC LIMIT 8"
            ).fetchall()

        self._json(
            200,
            {
                "stats": {
                    "customers": customers,
                    "activeCustomers": active_customers,
                    "accounts": accounts,
                    "activeAccounts": active_accounts,
                    "frozenAccounts": frozen_accounts,
                    "closedAccounts": closed_accounts,
                    "pendingTransactions": pending,
                    "pendingDeposits": pending_deposits,
                    "openTickets": open_tickets,
                    "pendingWires": pending_wires,
                    "pendingCardRequests": pending_card_requests,
                    "pendingLoans": pending_loans,
                    "pendingMoneyRequests": pending_money_requests,
                    "totalBalanceCents": total_balance,
                },
                "recentAccounts": [account_json(row) for row in recent_accounts],
                "recentAudit": [self._audit_json(row) for row in recent_audit],
            },
        )

    @staticmethod
    def _audit_json(row: sqlite3.Row) -> dict:
        return {
            "id": row["id"],
            "actorName": row["actor_name"] if "actor_name" in row.keys() else None,
            "action": row["action"],
            "targetType": row["target_type"],
            "targetId": row["target_id"],
            "detail": row["detail"],
            "createdAt": row["created_at"],
        }

    def _admin_customers(self, query: dict) -> None:
        self._require_user("admin")
        q = (query.get("q") or "").strip()
        like = f"%{q}%"
        with self.app.db() as conn:
            rows = conn.execute(
                "SELECT u.*, COUNT(a.id) AS account_count, "
                "COALESCE(SUM(CASE WHEN a.status != 'closed' THEN a.balance_cents ELSE 0 END), 0) AS total_cents "
                "FROM users u LEFT JOIN accounts a ON a.user_id = u.id "
                "WHERE u.role = 'customer' AND (? = '' OR u.name LIKE ? OR u.email LIKE ? OR u.phone LIKE ?) "
                "GROUP BY u.id ORDER BY u.created_at DESC, u.id DESC",
                (q, like, like, like),
            ).fetchall()

        self._json(
            200,
            {
                "customers": [
                    {
                        **user_json(row),
                        "accountCount": row["account_count"],
                        "totalBalanceCents": row["total_cents"],
                    }
                    for row in rows
                ]
            },
        )

    def _admin_customer_create(self) -> None:
        admin = self._require_user("admin")
        data = self._read_json()
        name = clean_text(data.get("name"), "Name", 80, required=True)
        email = clean_email(data.get("email"))
        phone = clean_text(data.get("phone"), "Phone", 40)
        temp_password = generate_temp_password()

        with self.app.db() as conn, conn:
            existing = conn.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone()
            if existing:
                raise ApiError(409, "A user with that email already exists.")
            user_id = conn.execute(
                "INSERT INTO users (name, email, phone, role, status, password_hash, "
                "must_change_password, created_at) VALUES (?, ?, ?, 'customer', 'active', ?, 1, ?)",
                (name, email, phone, hash_password(temp_password), store.iso_now()),
            ).lastrowid
            store.notify(
                conn, user_id, "Welcome to Futurebank",
                "Your account is ready. Change the temporary password, then your first account can be opened for you.",
                "account",
            )
            store.audit(conn, admin["id"], "created customer", "user", user_id, f"{name} · {email}")
            user = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()

        self._json(201, {"customer": user_json(user), "tempPassword": temp_password})

    def _admin_customer_update(self, customer_id: int) -> None:
        admin = self._require_user("admin")
        data = self._read_json()
        with self.app.db() as conn, conn:
            row = conn.execute(
                "SELECT * FROM users WHERE id = ? AND role = 'customer'", (customer_id,)
            ).fetchone()
            if not row:
                raise ApiError(404, "Customer not found.")

            name = clean_text(data.get("name", row["name"]), "Name", 80, required=True)
            email = clean_email(data.get("email", row["email"]))
            phone = clean_text(data.get("phone", row["phone"]), "Phone", 40)
            address = clean_text(data.get("addressLine", row["address_line"]), "Street address", 120)
            city = clean_text(data.get("city", row["city"]), "City", 60)
            state = clean_text(data.get("state", row["state"]), "State", 40)
            zip_code = clean_text(data.get("zip", row["zip"]), "ZIP code", 12)
            status = data.get("status", row["status"])
            if status not in ("active", "suspended"):
                raise ApiError(400, "Invalid customer status.")

            conflict = conn.execute(
                "SELECT id FROM users WHERE email = ? AND id != ?", (email, customer_id)
            ).fetchone()
            if conflict:
                raise ApiError(409, "A user with that email already exists.")

            conn.execute(
                "UPDATE users SET name = ?, email = ?, phone = ?, address_line = ?, city = ?, state = ?, "
                "zip = ?, status = ? WHERE id = ?",
                (name, email, phone, address, city, state, zip_code, status, customer_id),
            )
            if status == "suspended":
                conn.execute("DELETE FROM sessions WHERE user_id = ?", (customer_id,))
            changes = []
            for label, before, after in (
                ("name", row["name"], name),
                ("email", row["email"], email),
                ("phone", row["phone"], phone),
                ("status", row["status"], status),
            ):
                if before != after:
                    changes.append(f"{label}: {before or '—'} → {after or '—'}")
            store.audit(
                conn,
                admin["id"],
                "updated customer",
                "user",
                customer_id,
                "; ".join(changes) or "No changes",
            )
            updated = conn.execute("SELECT * FROM users WHERE id = ?", (customer_id,)).fetchone()

        self._json(200, {"customer": user_json(updated)})

    def _admin_customer_reset(self, customer_id: int) -> None:
        admin = self._require_user("admin")
        temp_password = generate_temp_password()
        with self.app.db() as conn, conn:
            row = conn.execute(
                "SELECT * FROM users WHERE id = ? AND role = 'customer'", (customer_id,)
            ).fetchone()
            if not row:
                raise ApiError(404, "Customer not found.")
            conn.execute(
                "UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?",
                (hash_password(temp_password), customer_id),
            )
            conn.execute("DELETE FROM sessions WHERE user_id = ?", (customer_id,))
            store.audit(conn, admin["id"], "reset password", "user", customer_id, row["email"])
        self._json(200, {"ok": True, "tempPassword": temp_password})

    def _admin_customer_detail(self, customer_id: int) -> None:
        self._require_user("admin")
        with self.app.db() as conn:
            customer = conn.execute(
                "SELECT * FROM users WHERE id = ? AND role = 'customer'", (customer_id,)
            ).fetchone()
            if not customer:
                raise ApiError(404, "Customer not found.")
            accounts = conn.execute(
                "SELECT * FROM accounts WHERE user_id = ? ORDER BY id", (customer_id,)
            ).fetchall()
            txns = conn.execute(
                "SELECT t.*, a.name AS account_name, a.last4 AS account_last4 "
                "FROM transactions t JOIN accounts a ON a.id = t.account_id "
                "WHERE a.user_id = ? ORDER BY t.occurred_at DESC, t.id DESC LIMIT 200",
                (customer_id,),
            ).fetchall()
            payees = conn.execute(
                "SELECT * FROM payees WHERE user_id = ? ORDER BY name", (customer_id,)
            ).fetchall()
            scheduled = conn.execute(
                "SELECT * FROM scheduled_payments WHERE user_id = ? ORDER BY next_date", (customer_id,)
            ).fetchall()
            support = conn.execute(
                "SELECT * FROM support_messages WHERE user_id = ? ORDER BY created_at DESC", (customer_id,)
            ).fetchall()
            support_replies = conn.execute(
                "SELECT r.* FROM support_replies r JOIN support_messages s ON s.id = r.ticket_id "
                "WHERE s.user_id = ? ORDER BY r.id",
                (customer_id,),
            ).fetchall()
            replies_by_ticket = {}
            for reply in support_replies:
                replies_by_ticket.setdefault(reply["ticket_id"], []).append(reply)
            deposits = conn.execute(
                "SELECT d.*, a.name AS account_name, a.last4 AS account_last4 FROM deposits d "
                "JOIN accounts a ON a.id = d.account_id WHERE d.user_id = ? ORDER BY d.created_at DESC",
                (customer_id,),
            ).fetchall()
            loans = conn.execute(
                "SELECT l.*, a.name AS account_name, a.last4 AS account_last4 FROM loans l "
                "JOIN accounts a ON a.id = l.account_id WHERE l.user_id = ? "
                "ORDER BY l.created_at DESC, l.id DESC",
                (customer_id,),
            ).fetchall()
            login_events = conn.execute(
                "SELECT * FROM login_events WHERE user_id = ? ORDER BY occurred_at DESC LIMIT 20",
                (customer_id,),
            ).fetchall()
            notifications = conn.execute(
                "SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 30",
                (customer_id,),
            ).fetchall()

        self._json(
            200,
            {
                "customer": {
                    **user_json(customer),
                    "accountCount": len(accounts),
                    "totalBalanceCents": sum(
                        row["balance_cents"] for row in accounts if row["status"] != "closed"
                    ),
                },
                "accounts": [account_json(row) for row in accounts],
                "transactions": [txn_json(row) for row in txns],
                "payees": [payee_json(row) for row in payees],
                "scheduled": [scheduled_json(row) for row in scheduled],
                "support": [support_json(row, replies_by_ticket.get(row["id"], [])) for row in support],
                "deposits": [deposit_json(row) for row in deposits],
                "loans": [loan_json(row) for row in loans],
                "loginEvents": [login_json(row) for row in login_events],
                "notifications": [notification_json(row) for row in notifications],
            },
        )

    def _admin_customer_avatar(self, customer_id: int) -> None:
        self._require_user("admin")
        with self.app.db() as conn:
            row = conn.execute(
                "SELECT avatar, avatar_mime FROM users WHERE id = ? AND role = 'customer'",
                (customer_id,),
            ).fetchone()
        if not row or not row["avatar"]:
            raise ApiError(404, "No profile photo.")
        self._image(bytes(row["avatar"]), row["avatar_mime"] or "image/jpeg")

    def _admin_support(self) -> None:
        self._require_user("admin")
        with self.app.db() as conn:
            rows = conn.execute(
                "SELECT s.*, u.name AS owner_name, u.email AS owner_email FROM support_messages s "
                "JOIN users u ON u.id = s.user_id ORDER BY "
                "CASE s.status WHEN 'open' THEN 0 ELSE 1 END, s.created_at DESC"
            ).fetchall()
            replies = conn.execute("SELECT * FROM support_replies ORDER BY id").fetchall()
        replies_by_ticket = {}
        for reply in replies:
            replies_by_ticket.setdefault(reply["ticket_id"], []).append(reply)
        tickets = []
        unread = 0
        for row in rows:
            payload = support_json(row, replies_by_ticket.get(row["id"], []))
            payload["unread"] = support_unread(row, payload, "admin")
            unread += payload["unread"]
            tickets.append(payload)
        self._json(200, {"tickets": tickets, "unread": unread})

    def _admin_support_read(self, ticket_id: int) -> None:
        self._require_user("admin")
        data = self._read_json()
        with self.app.db() as conn, conn:
            row = conn.execute(
                "SELECT id FROM support_messages WHERE id = ?", (ticket_id,)
            ).fetchone()
            if not row:
                raise ApiError(404, "Ticket not found.")
            marker = support_apply_read(conn, ticket_id, "support", data.get("through"))
        self._json(200, {"ok": True, "readAt": marker})

    def _admin_support_typing(self, ticket_id: int) -> None:
        self._require_user("admin")
        with self.app.db() as conn:
            row = conn.execute(
                "SELECT id FROM support_messages WHERE id = ?", (ticket_id,)
            ).fetchone()
        if not row:
            raise ApiError(404, "Ticket not found.")
        mark_typing(ticket_id, "support")
        self._json(200, {"ok": True})

    def _admin_support_reply(self, ticket_id: int) -> None:
        admin = self._require_user("admin")
        data = self._read_json()
        reply = clean_text(data.get("reply"), "Reply", 2000)
        status = data.get("status", "answered")
        if status not in ("open", "answered", "closed"):
            raise ApiError(400, "Invalid ticket status.")
        if not reply and status != "closed":
            raise ApiError(400, "Write a reply before sending.")
        with self.app.db() as conn, conn:
            row = conn.execute("SELECT * FROM support_messages WHERE id = ?", (ticket_id,)).fetchone()
            if not row:
                raise ApiError(404, "Ticket not found.")
            now = support_now()
            final_reply = reply or row["reply"]
            conn.execute(
                "UPDATE support_messages SET reply = ?, status = ?, replied_at = ? WHERE id = ?",
                (final_reply, status, now, ticket_id),
            )
            support_apply_read(conn, ticket_id, "support", data.get("through"))
            if reply:
                conn.execute(
                    "INSERT INTO support_replies (ticket_id, author, author_id, body, created_at) "
                    "VALUES (?, 'support', ?, ?, ?)",
                    (ticket_id, admin["id"], reply, now),
                )
                store.notify(
                    conn, row["user_id"], "Support replied",
                    f"\"{row['subject']}\" has a reply from Futurebank support.", "support",
                )
            store.audit(conn, admin["id"], "replied to support", "support", ticket_id, row["subject"])
        self._json(200, {"ok": True})

    def _admin_deposits(self) -> None:
        self._require_user("admin")
        with self.app.db() as conn:
            rows = conn.execute(
                "SELECT d.*, a.name AS account_name, a.last4 AS account_last4, "
                "u.name AS owner_name, u.email AS owner_email FROM deposits d "
                "JOIN accounts a ON a.id = d.account_id JOIN users u ON u.id = d.user_id "
                "ORDER BY CASE d.status WHEN 'pending' THEN 0 ELSE 1 END, d.created_at DESC"
            ).fetchall()
        self._json(200, {"deposits": [deposit_json(row) for row in rows]})

    def _admin_deposit_review(self, deposit_id: int) -> None:
        admin = self._require_user("admin")
        data = self._read_json()
        status = data.get("status")
        if status not in ("approved", "rejected"):
            raise ApiError(400, "Choose approved or rejected.")
        sender = clean_text(data.get("senderName"), "Sender name", 80)
        with self.app.db() as conn, conn:
            deposit = conn.execute("SELECT * FROM deposits WHERE id = ?", (deposit_id,)).fetchone()
            if not deposit:
                raise ApiError(404, "Deposit not found.")
            if deposit["status"] != "pending":
                raise ApiError(400, "This deposit has already been reviewed.")
            account = conn.execute(
                "SELECT * FROM accounts WHERE id = ?", (deposit["account_id"],)
            ).fetchone()
            if not account:
                raise ApiError(404, "Account not found.")
            now = store.iso_now()
            conn.execute(
                "UPDATE deposits SET status = ?, reviewed_at = ?, reviewed_by = ?, sender_name = ? WHERE id = ?",
                (status, now, admin["id"], sender, deposit_id),
            )
            if status == "approved":
                if account["status"] == "closed":
                    raise ApiError(400, "The destination account is closed.")
                conn.execute(
                    "UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?",
                    (deposit["amount_cents"], now, account["id"]),
                )
                reference = f" ••{deposit['check_number']}" if deposit["check_number"] else ""
                label = f"Deposit from {sender}" if sender else "Mobile deposit"
                conn.execute(
                    "INSERT INTO transactions (account_id, description, category, amount_cents, status, "
                    "occurred_at, reference, counterparty, created_by, created_at) "
                    "VALUES (?, ?, 'Deposit', ?, 'completed', ?, ?, ?, ?, ?)",
                    (
                        account["id"], f"{label}{reference}"[:100],
                        deposit["amount_cents"], now, new_reference(), sender,
                        admin["id"], now,
                    ),
                )
            store.notify(
                conn,
                deposit["user_id"],
                "Deposit cleared" if status == "approved" else "Deposit not completed",
                (
                    f"{deposit['amount_cents'] / 100:,.2f} was added to {account['name']}."
                    if status == "approved"
                    else f"Your {deposit['amount_cents'] / 100:,.2f} deposit could not be completed. Contact support for details."
                ),
                "deposit",
            )
            store.audit(
                conn, admin["id"], f"{status} deposit", "deposit", deposit_id,
                f"{deposit['amount_cents']} cents · account {deposit['account_id']}",
            )
        self._json(200, {"ok": True})

    def _admin_accounts(self, query: dict) -> None:
        self._require_user("admin")
        q = (query.get("q") or "").strip()
        status = (query.get("status") or "").strip()
        customer_id = (query.get("customerId") or "").strip()
        like = f"%{q}%"
        clauses = ["(? = '' OR a.name LIKE ? OR a.last4 LIKE ? OR a.account_number LIKE ? OR u.name LIKE ? OR u.email LIKE ?)"]
        params: list = [q, like, like, like, like, like]
        if status in ("active", "frozen", "closed"):
            clauses.append("a.status = ?")
            params.append(status)
        if customer_id.isdigit():
            clauses.append("a.user_id = ?")
            params.append(int(customer_id))
        where = " AND ".join(clauses)
        with self.app.db() as conn:
            rows = conn.execute(
                "SELECT a.*, u.name AS owner_name, u.email AS owner_email "
                "FROM accounts a JOIN users u ON u.id = a.user_id "
                f"WHERE {where} ORDER BY a.id DESC",
                params,
            ).fetchall()
        self._json(200, {"accounts": [account_json(row) for row in rows]})

    def _admin_account_create(self) -> None:
        admin = self._require_user("admin")
        data = self._read_json()
        customer_id = clean_int(data.get("customerId"), "Customer", 1)
        name = clean_text(data.get("name"), "Account name", 60, required=True)
        kind = data.get("type")
        if kind not in ("checking", "savings", "card"):
            raise ApiError(400, "Choose an account type.")
        last4 = clean_last4(data.get("last4") or f"{int(time.time()) % 10000:04d}")
        opening = clean_int(data.get("openingBalanceCents", 0), "Starting amount", -9_000_000_000, 9_000_000_000)
        opening_description = clean_text(
            data.get("openingDescription"), "Transaction description", 80
        ) or "Initial deposit"
        limit = clean_int(data.get("creditLimitCents", 0), "Credit limit", 0, 9_000_000_000)
        meta = clean_text(data.get("meta"), "Footnote", 80)
        cardholder = clean_text(data.get("cardholderName"), "Cardholder name", 80)
        brand = clean_card_brand(data.get("cardBrand") or "other") if kind == "card" else ""
        expiry = clean_card_expiry(data.get("cardExpiry")) if kind == "card" else ""

        with self.app.db() as conn, conn:
            customer = conn.execute(
                "SELECT * FROM users WHERE id = ? AND role = 'customer'", (customer_id,)
            ).fetchone()
            if not customer:
                raise ApiError(404, "Customer not found.")
            if kind == "card" and not cardholder:
                cardholder = customer["name"]
            now = store.iso_now()
            account_number = store.new_account_number(conn)
            account_id = conn.execute(
                "INSERT INTO accounts (user_id, name, type, last4, account_number, balance_cents, "
                "credit_limit_cents, status, cardholder_name, card_brand, card_expiry, meta, "
                "created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)",
                (
                    customer_id, name, kind, last4, account_number, opening, limit,
                    cardholder, brand, expiry, meta, now, now,
                ),
            ).lastrowid
            if opening:
                conn.execute(
                    "INSERT INTO transactions (account_id, description, category, amount_cents, status, "
                    "occurred_at, reference, created_by, created_at) VALUES (?, ?, 'Adjustment', ?, "
                    "'completed', ?, ?, ?, ?)",
                    (account_id, opening_description, opening, now, new_reference(), admin["id"], now),
                )
            store.audit(
                conn,
                admin["id"],
                "created account",
                "account",
                account_id,
                f"{customer['name']} · {name} ••{last4}",
            )
            row = conn.execute(
                "SELECT a.*, u.name AS owner_name, u.email AS owner_email FROM accounts a "
                "JOIN users u ON u.id = a.user_id WHERE a.id = ?",
                (account_id,),
            ).fetchone()
        self._json(201, {"account": account_json(row)})

    def _admin_account_update(self, account_id: int) -> None:
        admin = self._require_user("admin")
        data = self._read_json()
        with self.app.db() as conn, conn:
            row = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            if not row:
                raise ApiError(404, "Account not found.")
            name = clean_text(data.get("name", row["name"]), "Account name", 60, required=True)
            kind = data.get("type", row["type"])
            if kind not in ("checking", "savings", "card"):
                raise ApiError(400, "Choose an account type.")
            last4 = clean_last4(data.get("last4", row["last4"]))
            limit = clean_int(
                data.get("creditLimitCents", row["credit_limit_cents"]), "Credit limit", 0, 9_000_000_000
            )
            meta = clean_text(data.get("meta", row["meta"]), "Footnote", 80)
            status = data.get("status", row["status"])
            if status not in ("active", "frozen", "closed"):
                raise ApiError(400, "Invalid account status.")
            cardholder = clean_text(
                data.get("cardholderName", row["cardholder_name"]), "Cardholder name", 80
            )
            brand = clean_card_brand(
                data.get("cardBrand", row["card_brand"] or "other")
            ) if kind == "card" else ""
            expiry = clean_card_expiry(
                data.get("cardExpiry", row["card_expiry"])
            ) if kind == "card" else ""
            if kind == "card" and not cardholder:
                cardholder = row["cardholder_name"]

            conn.execute(
                "UPDATE accounts SET name = ?, type = ?, last4 = ?, credit_limit_cents = ?, "
                "meta = ?, status = ?, cardholder_name = ?, card_brand = ?, card_expiry = ?, "
                "updated_at = ? WHERE id = ?",
                (
                    name, kind, last4, limit, meta, status, cardholder, brand, expiry,
                    store.iso_now(), account_id,
                ),
            )
            changes = []
            for label, before, after in (
                ("name", row["name"], name),
                ("type", row["type"], kind),
                ("last4", row["last4"], last4),
                ("limit", row["credit_limit_cents"], limit),
                ("status", row["status"], status),
                ("cardholder", row["cardholder_name"], cardholder),
                ("brand", row["card_brand"], brand),
                ("expiry", row["card_expiry"], expiry),
            ):
                if before != after:
                    changes.append(f"{label}: {before} → {after}")
            store.audit(
                conn,
                admin["id"],
                "updated account",
                "account",
                account_id,
                "; ".join(changes) or "No changes",
            )
            updated = conn.execute(
                "SELECT a.*, u.name AS owner_name, u.email AS owner_email FROM accounts a "
                "JOIN users u ON u.id = a.user_id WHERE a.id = ?",
                (account_id,),
            ).fetchone()
        self._json(200, {"account": account_json(updated)})

    def _admin_account_status(self, account_id: int) -> None:
        admin = self._require_user("admin")
        data = self._read_json()
        status = data.get("status")
        if status not in ("active", "frozen", "closed"):
            raise ApiError(400, "Invalid account status.")
        with self.app.db() as conn, conn:
            row = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            if not row:
                raise ApiError(404, "Account not found.")
            conn.execute(
                "UPDATE accounts SET status = ?, updated_at = ? WHERE id = ?",
                (status, store.iso_now(), account_id),
            )
            action = {
                "frozen": "froze account",
                "active": "unfroze account",
                "closed": "closed account",
            }[status]
            store.audit(conn, admin["id"], action, "account", account_id, f"{row['name']} ••{row['last4']}")
        self._json(200, {"ok": True, "status": status})

    def _admin_account_adjust(self, account_id: int) -> None:
        admin = self._require_user("admin")
        data = self._read_json()
        amount = clean_int(data.get("amountCents"), "Amount", -9_000_000_000, 9_000_000_000)
        if amount == 0:
            raise ApiError(400, "Enter an amount other than zero.")
        reason = clean_text(data.get("reason"), "Reason", 100, required=True)
        with self.app.db() as conn, conn:
            row = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            if not row:
                raise ApiError(404, "Account not found.")
            now = store.iso_now()
            conn.execute(
                "UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?",
                (amount, now, account_id),
            )
            conn.execute(
                "INSERT INTO transactions (account_id, description, category, amount_cents, status, "
                "occurred_at, reference, created_by, created_at) VALUES (?, ?, 'Adjustment', ?, 'completed', ?, ?, ?, ?)",
                (account_id, f"Account adjustment — {reason}"[:100], amount, now, new_reference(), admin["id"], now),
            )
            store.audit(
                conn,
                admin["id"],
                "adjusted balance",
                "account",
                account_id,
                f"{row['name']} ••{row['last4']} · {amount:+d} cents · {reason}",
            )
        self._json(200, {"ok": True})

    def _admin_transactions(self, query: dict) -> None:
        self._require_user("admin")
        q = (query.get("q") or "").strip()
        status = (query.get("status") or "").strip()
        account_id = (query.get("accountId") or "").strip()
        like = f"%{q}%"
        clauses = ["(? = '' OR t.description LIKE ? OR t.category LIKE ? OR t.counterparty LIKE ? OR u.name LIKE ? OR a.name LIKE ?)"]
        params: list = [q, like, like, like, like, like]
        if status in ("completed", "pending"):
            clauses.append("t.status = ?")
            params.append(status)
        if account_id.isdigit():
            clauses.append("t.account_id = ?")
            params.append(int(account_id))
        where = " AND ".join(clauses)
        with self.app.db() as conn:
            rows = conn.execute(
                "SELECT t.*, a.name AS account_name, a.last4 AS account_last4, u.name AS owner_name "
                "FROM transactions t JOIN accounts a ON a.id = t.account_id "
                "JOIN users u ON u.id = a.user_id "
                f"WHERE {where} ORDER BY t.occurred_at DESC, t.id DESC LIMIT 500",
                params,
            ).fetchall()
        self._json(200, {"transactions": [txn_json(row) for row in rows]})

    def _admin_transaction_create(self) -> None:
        admin = self._require_user("admin")
        data = self._read_json()
        account_id = clean_int(data.get("accountId"), "Account", 1)
        description = clean_text(data.get("description"), "Description", 100, required=True)
        category = clean_text(data.get("category") or "General", "Category", 40)
        amount = clean_int(data.get("amountCents"), "Amount", -9_000_000_000, 9_000_000_000)
        if amount == 0:
            raise ApiError(400, "Enter an amount other than zero.")
        counterparty = clean_text(data.get("counterparty"), "Name", 80)
        status = data.get("status", "completed")
        if status not in ("completed", "pending"):
            raise ApiError(400, "Invalid transaction status.")
        occurred = clean_iso(data.get("occurredAt"))

        with self.app.db() as conn, conn:
            account = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            if not account:
                raise ApiError(404, "Account not found.")
            now = store.iso_now()
            conn.execute(
                "UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?",
                (amount, now, account_id),
            )
            txn_id = conn.execute(
                "INSERT INTO transactions (account_id, description, category, amount_cents, status, "
                "occurred_at, reference, counterparty, created_by, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    account_id, description, category, amount, status, occurred,
                    new_reference(), counterparty, admin["id"], now,
                ),
            ).lastrowid
            store.audit(
                conn,
                admin["id"],
                "created transaction",
                "transaction",
                txn_id,
                f"{description} · {amount:+d} cents · account {account_id}",
            )
            row = conn.execute(
                "SELECT t.*, a.name AS account_name, a.last4 AS account_last4, u.name AS owner_name "
                "FROM transactions t JOIN accounts a ON a.id = t.account_id "
                "JOIN users u ON u.id = a.user_id WHERE t.id = ?",
                (txn_id,),
            ).fetchone()
        self._json(201, {"transaction": txn_json(row)})

    def _admin_transaction_update(self, txn_id: int) -> None:
        admin = self._require_user("admin")
        data = self._read_json()
        with self.app.db() as conn, conn:
            old = conn.execute("SELECT * FROM transactions WHERE id = ?", (txn_id,)).fetchone()
            if not old:
                raise ApiError(404, "Transaction not found.")
            linked = conn.execute(
                "SELECT 1 FROM money_requests WHERE transaction_id = ? AND status = 'pending' "
                "UNION ALL SELECT 1 FROM wire_requests WHERE transaction_id = ? AND status = 'pending'",
                (txn_id, txn_id),
            ).fetchone()
            if linked:
                raise ApiError(400, "This transaction is linked to a pending request. Process the request first.")
            account_id = clean_int(data.get("accountId", old["account_id"]), "Account", 1)
            new_account = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
            if not new_account:
                raise ApiError(404, "Account not found.")
            description = clean_text(data.get("description", old["description"]), "Description", 100, required=True)
            category = clean_text(data.get("category", old["category"]), "Category", 40)
            amount = clean_int(
                data.get("amountCents", old["amount_cents"]), "Amount", -9_000_000_000, 9_000_000_000
            )
            if amount == 0:
                raise ApiError(400, "Enter an amount other than zero.")
            counterparty = clean_text(data.get("counterparty", old["counterparty"]), "Name", 80)
            status = data.get("status", old["status"])
            if status not in ("completed", "pending"):
                raise ApiError(400, "Invalid transaction status.")
            occurred = clean_iso(data.get("occurredAt", old["occurred_at"]))
            now = store.iso_now()

            conn.execute(
                "UPDATE accounts SET balance_cents = balance_cents - ?, updated_at = ? WHERE id = ?",
                (old["amount_cents"], now, old["account_id"]),
            )
            conn.execute(
                "UPDATE accounts SET balance_cents = balance_cents + ?, updated_at = ? WHERE id = ?",
                (amount, now, account_id),
            )
            conn.execute(
                "UPDATE transactions SET account_id = ?, description = ?, category = ?, amount_cents = ?, "
                "status = ?, occurred_at = ?, counterparty = ? WHERE id = ?",
                (account_id, description, category, amount, status, occurred, counterparty, txn_id),
            )
            store.audit(
                conn,
                admin["id"],
                "updated transaction",
                "transaction",
                txn_id,
                f"{description} · {amount:+d} cents · account {account_id}",
            )
            row = conn.execute(
                "SELECT t.*, a.name AS account_name, a.last4 AS account_last4, u.name AS owner_name "
                "FROM transactions t JOIN accounts a ON a.id = t.account_id "
                "JOIN users u ON u.id = a.user_id WHERE t.id = ?",
                (txn_id,),
            ).fetchone()
        self._json(200, {"transaction": txn_json(row)})

    def _admin_transaction_delete(self, txn_id: int) -> None:
        admin = self._require_user("admin")
        with self.app.db() as conn, conn:
            old = conn.execute("SELECT * FROM transactions WHERE id = ?", (txn_id,)).fetchone()
            if not old:
                raise ApiError(404, "Transaction not found.")
            linked = conn.execute(
                "SELECT 1 FROM money_requests WHERE transaction_id = ? AND status = 'pending' "
                "UNION ALL SELECT 1 FROM wire_requests WHERE transaction_id = ? AND status = 'pending'",
                (txn_id, txn_id),
            ).fetchone()
            if linked:
                raise ApiError(400, "This transaction is linked to a pending request. Process the request first.")
            conn.execute(
                "UPDATE accounts SET balance_cents = balance_cents - ?, updated_at = ? WHERE id = ?",
                (old["amount_cents"], store.iso_now(), old["account_id"]),
            )
            conn.execute("DELETE FROM transactions WHERE id = ?", (txn_id,))
            store.audit(
                conn,
                admin["id"],
                "deleted transaction",
                "transaction",
                txn_id,
                f"{old['description']} · {old['amount_cents']:+d} cents",
            )
        self._json(200, {"ok": True})

    def _admin_audit(self) -> None:
        self._require_user("admin")
        with self.app.db() as conn:
            rows = conn.execute(
                "SELECT l.*, u.name AS actor_name FROM audit_log l "
                "LEFT JOIN users u ON u.id = l.actor_id "
                "ORDER BY l.created_at DESC, l.id DESC LIMIT 250"
            ).fetchall()
        self._json(200, {"audit": [self._audit_json(row) for row in rows]})


def build_app(db_path: str | Path = DEFAULT_DB) -> App:
    app = App(db_path)
    app.init()
    return app


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Futurebank online banking server")
    parser.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8000")))
    parser.add_argument("--db", default=os.environ.get("FUTUREBANK_DB", str(DEFAULT_DB)))
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    app = build_app(args.db)
    server = FuturebankServer((args.host, args.port), app)
    host, port = server.server_address[:2]
    print(f"Futurebank running at http://{host}:{port}", flush=True)
    with app.db() as conn:
        has_admin = bool(
            conn.execute("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1").fetchone()
        )
    if not has_admin:
        print(
            f"First run: open http://{host}:{port}/admin to create the administrator account.",
            flush=True,
        )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping Futurebank.", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
