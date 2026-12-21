"""HTTP integration tests for the Cloudflare Worker implementation.

Spawns worker/test_server.mjs (Worker + local D1 shim) on a temp SQLite file.
WorkerServerTests reuses the API contract tests from test_server.py;
WorkerFeatureTests covers Worker-only behavior (live support, headers, races).

Run with:  python3 -m unittest -v test_worker.py
"""

from __future__ import annotations

import json
import os
import select
import shutil
import sqlite3
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

import server as fb
import test_server

ROOT = Path(__file__).resolve().parent
NODE = shutil.which("node") or "node"
LIB_PATH = os.environ.get("LD_LIBRARY_PATH", "/data/user/0/com.closecode/file/u/lib")

BANNED_CUSTOMER_WORDS = (
    "admin", "back office", "back-office", "approved", "approval", "review", "posted", "posting",
)
FAQ_LANGUAGES = ("en", "es", "fr", "de", "vi", "th")


def faq_payload(q="How does a transfer work?", a="Transfers move money between accounts.",
                category="transfers", popular=True, sort_order=0, enabled=True):
    return {
        "category": category,
        "popular": popular,
        "sortOrder": sort_order,
        "enabled": enabled,
        "translations": {
            lang: {"q": f"{q} [{lang}]", "a": f"{a} [{lang}]"} for lang in FAQ_LANGUAGES
        },
    }


class WorkerProcess:
    def __init__(self, db_path: Path):
        self.db_path = db_path
        self.proc = None
        self.port = None

    def start(self, timeout: float = 20.0):
        env = dict(os.environ)
        if LIB_PATH:
            env["LD_LIBRARY_PATH"] = LIB_PATH
        env["PBKDF2_ITERATIONS"] = "1000"
        self.proc = subprocess.Popen(
            [
                NODE,
                str(ROOT / "worker" / "test_server.mjs"),
                "--db",
                str(self.db_path),
                "--port",
                "0",
            ],
            cwd=str(ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.proc.poll() is not None:
                err = self.proc.stderr.read() if self.proc.stderr else ""
                raise RuntimeError(f"Worker harness exited early: {err}")
            ready, _, _ = select.select([self.proc.stdout], [], [], 0.1)
            if not ready:
                continue
            line = self.proc.stdout.readline()
            if not line:
                continue
            if line.startswith("READY "):
                self.port = int(line.split()[1])
                return
        self.stop()
        raise RuntimeError("Worker harness did not become ready in time")

    def stop(self):
        if self.proc is None:
            return
        try:
            if self.proc.poll() is None:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
                    self.proc.wait(timeout=3)
        finally:
            for stream in (self.proc.stdout, self.proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except Exception:
                        pass
            self.proc = None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _decode(raw: bytes):
    if not raw:
        return None
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return raw.decode("utf-8", errors="replace")


def raw_request(base, method, path, payload=None, headers=None, raw_body=None, opener=None):
    data = raw_body
    all_headers = dict(headers or {})
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        all_headers.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(base + path, data=data, headers=all_headers, method=method)
    op = opener or urllib.request.build_opener(_NoRedirect())
    try:
        with op.open(req) as response:
            return response.status, _decode(response.read()), response.headers
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        code = exc.code
        hdrs = exc.headers
        exc.close()
        return code, _decode(raw), hdrs


class WorkerHarness(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "worker-test.db"
        self.worker = WorkerProcess(self.db_path)
        self.worker.start()
        self.base = f"http://127.0.0.1:{self.worker.port}"
        self.client = test_server.Client(self.base)
        self.bootstrap()

    def tearDown(self):
        self.worker.stop()
        self.tmp.cleanup()

    def bootstrap(self):
        setup = test_server.Client(self.base)
        status, body, _ = setup.request(
            "POST",
            "/api/auth/setup-admin",
            {"name": "Morgan Hale", "email": "admin@futurebank.test", "phone": "+1 (555) 010-2200",
             "password": "Admin2468"},
        )
        self.assertEqual(status, 201, body)
        self.setup_body = body
        self.admin_id = body["user"]["id"]
        self.recovery_codes = body.get("recoveryCodes") or []
        self.assertEqual(len(self.recovery_codes), 8)
        self.assertEqual(len(set(self.recovery_codes)), 8)

        status, body, _ = test_server.Client(self.base).request(
            "POST",
            "/api/auth/register",
            {"name": "Alex Morgan", "email": "alex@futurebank.test", "phone": "+1 (555) 010-4821",
             "password": "Demo2468"},
        )
        self.assertEqual(status, 201, body)
        self.alex_id = body["user"]["id"]

        status, body, _ = test_server.Client(self.base).request(
            "POST",
            "/api/auth/register",
            {"name": "Priya Shah", "email": "priya@futurebank.test", "password": "Priya2468"},
        )
        self.assertEqual(status, 201, body)
        self.priya_id = body["user"]["id"]

        # Registration auto-opens an Everyday Checking account; remove those
        # and reset the sequence so the seeded accounts below get IDs 1-5.
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute(
                "DELETE FROM accounts WHERE user_id IN (?, ?)", (self.alex_id, self.priya_id)
            )
            conn.execute("DELETE FROM sqlite_sequence WHERE name = 'accounts'")
            conn.commit()
        finally:
            conn.close()

        admin = self.admin()

        def account(customer_id, name, kind, last4, opening, limit=0):
            status, body, _ = admin.request(
                "POST",
                "/api/admin/accounts",
                {"customerId": customer_id, "name": name, "type": kind, "last4": last4,
                 "openingBalanceCents": opening, "creditLimitCents": limit},
            )
            self.assertEqual(status, 201, body)
            return body["account"]["id"]

        account(self.alex_id, "Everyday Checking", "checking", "4821", 824_619)
        account(self.alex_id, "Savings", "savings", "7710", 1_662_123)
        account(self.alex_id, "Futurebank Card", "card", "3092", -41_287, 500_000)
        account(self.priya_id, "Everyday Checking", "checking", "5533", 312_044)
        account(self.priya_id, "Savings", "savings", "9021", 845_000)

        status, body, _ = admin.request(
            "POST", "/api/admin/transactions",
            {"accountId": 1, "description": "Corner Coffee", "category": "Dining",
             "amountCents": -675, "status": "completed"},
        )
        self.assertEqual(status, 201, body)

    def admin(self):
        client = test_server.Client(self.base)
        status, body, _ = client.login("admin@futurebank.test", "Admin2468")
        self.assertEqual(status, 200, body)
        return client

    def customer(self):
        client = test_server.Client(self.base)
        status, body, _ = client.login("alex@futurebank.test", "Demo2468")
        self.assertEqual(status, 200, body)
        self.set_pin(client)
        return client

    def set_pin(self, client, password="Demo2468", pin="5678"):
        status, body, _ = client.request(
            "POST", "/api/customer/pin", {"pin": pin, "password": password}
        )
        self.assertEqual(status, 200, body)
        client.pin = pin

    def overview(self, client):
        status, body, _ = client.request("GET", "/api/customer/overview")
        self.assertEqual(status, 200, body)
        return body

    def find_account(self, overview, name):
        return next(item for item in overview["accounts"] if item["name"] == name)


class WorkerServerTests(WorkerHarness, test_server.ServerTests):
    def test_account_number_backfill_fills_missing_values(self):
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute("UPDATE accounts SET account_number = '' WHERE id = 1")
            conn.commit()
        finally:
            conn.close()
        admin = self.admin()
        status, body, _ = admin.request("GET", "/api/admin/accounts")
        self.assertEqual(status, 200, body)
        conn = sqlite3.connect(self.db_path)
        try:
            row = conn.execute("SELECT account_number FROM accounts WHERE id = 1").fetchone()
        finally:
            conn.close()
        self.assertRegex(row[0], r"^\d{10}$")

    def test_registration_stores_language(self):
        for language in ("en", "es", "fr", "de", "vi", "th"):
            status, body, _ = test_server.Client(self.base).request(
                "POST",
                "/api/auth/register",
                {
                    "name": f"Lang {language}",
                    "email": f"lang-{language}@futurebank.test",
                    "password": "Lang2468",
                    "language": language,
                },
            )
            self.assertEqual(status, 201, body)
            self.assertEqual(body["user"]["language"], language)

        status, body, _ = test_server.Client(self.base).request(
            "POST",
            "/api/auth/register",
            {"name": "No Language", "email": "nolanguage@futurebank.test", "password": "NoLang2468",
             "language": "xx"},
        )
        self.assertEqual(status, 400, body)
        self.assertIn("supported language", body["error"])

    def test_language_preference_persists(self):
        customer = self.customer()
        for language in ("es", "de", "th", "fr", "vi", "en"):
            status, body, _ = customer.request(
                "POST", "/api/customer/preferences", {"language": language}
            )
            self.assertEqual(status, 200, body)
            self.assertEqual(body["user"]["language"], language)
            data = self.overview(customer)
            self.assertEqual(data["user"]["language"], language)

        status, body, _ = customer.request(
            "POST", "/api/customer/preferences", {"language": "xx"}
        )
        self.assertEqual(status, 400, body)
        self.assertIn("supported language", body["error"])

    def test_login_throttle(self):
        client = test_server.Client(self.base)
        for _ in range(5):
            status, body, _ = client.login("alex@futurebank.test", "not-the-password")
            self.assertEqual(status, 401, body)
        status, body, _ = client.login("alex@futurebank.test", "Demo2468")
        self.assertEqual(status, 429, body)
        self.assertIn("Too many", body["error"])

    def test_admin_creates_customer_and_account(self):
        admin = self.admin()
        status, body, _ = admin.request(
            "POST", "/api/admin/customers",
            {"name": "Jamie Rivera", "email": "jamie@example.test", "phone": "+1 555 010 9999"},
        )
        self.assertEqual(status, 201, body)
        customer_id = body["customer"]["id"]
        password = body["tempPassword"]
        self.assertTrue(password.startswith("FB-"))
        opened = body["account"]
        self.assertEqual(opened["name"], "Everyday Checking")
        self.assertEqual(opened["type"], "checking")
        self.assertEqual(opened["balanceCents"], 0)

        customer = test_server.Client(self.base)
        status, login_body, _ = customer.login("jamie@example.test", password)
        self.assertEqual(status, 200, login_body)
        self.assertTrue(login_body["user"]["mustChangePassword"])
        data = self.overview(customer)
        self.assertEqual(len(data["accounts"]), 1)
        auto = data["accounts"][0]
        self.assertEqual(auto["id"], opened["id"])
        self.assertEqual(auto["name"], "Everyday Checking")
        self.assertEqual(auto["balanceCents"], 0)

        status, body, _ = admin.request(
            "POST", "/api/admin/accounts",
            {"customerId": customer_id, "name": "Jamie Checking", "type": "checking",
             "last4": "9012", "openingBalanceCents": 50_000},
        )
        self.assertEqual(status, 201, body)
        account_id = body["account"]["id"]

        # A temporary password must be changed before money moves.
        status, body, _ = customer.request(
            "POST", "/api/customer/payments",
            {"accountId": account_id, "amountCents": 100, "kind": "send", "counterparty": "Sam"},
        )
        self.assertEqual(status, 403, body)
        self.assertIn("temporary password", body["error"].lower())

        status, body, _ = customer.request(
            "POST", "/api/auth/change-password",
            {"currentPassword": password, "newPassword": "Jamie2468"},
        )
        self.assertEqual(status, 200, body)
        self.assertFalse(self.overview(customer)["user"]["mustChangePassword"])

        data = self.overview(customer)
        self.assertEqual(len(data["accounts"]), 2)
        jamie = next(a for a in data["accounts"] if a["id"] == account_id)
        self.assertEqual(jamie["name"], "Jamie Checking")
        self.assertEqual(jamie["balanceCents"], 50_000)
        opening = [t for t in data["transactions"] if t["accountId"] == account_id]
        self.assertEqual(len(opening), 1)
        self.assertEqual(opening[0]["description"], "Initial deposit")

        status, body, _ = admin.request(
            "POST", f"/api/admin/accounts/{account_id}/adjust",
            {"amountCents": -5_000, "reason": "Fee reversal"},
        )
        self.assertEqual(status, 200, body)
        data = self.overview(customer)
        self.assertEqual(
            next(a for a in data["accounts"] if a["id"] == account_id)["balanceCents"], 45_000
        )

        status, body, _ = admin.request(
            "POST", f"/api/admin/accounts/{account_id}/status", {"status": "frozen"}
        )
        self.assertEqual(status, 200, body)
        data = self.overview(customer)
        self.assertEqual(
            next(a for a in data["accounts"] if a["id"] == account_id)["status"], "frozen"
        )

        status, body, _ = customer.request(
            "POST", "/api/customer/payments",
            {"accountId": account_id, "amountCents": 100, "kind": "send", "counterparty": "Sam"},
        )
        self.assertEqual(status, 400)
        self.assertIn("frozen", body["error"].lower())

        # Freeze/unfreeze must show up in the customer's own app immediately.
        admin.request("POST", f"/api/admin/accounts/{account_id}/status", {"status": "active"})
        self.assertEqual(
            next(a for a in self.overview(customer)["accounts"] if a["id"] == account_id)["status"],
            "active",
        )

    def test_registration_creates_a_real_customer(self):
        status, body, _ = test_server.Client(self.base).request(
            "POST", "/api/auth/register",
            {"name": "Robin Lee", "email": "robin@futurebank.test", "password": "Robin2468"},
        )
        self.assertEqual(status, 201, body)
        self.assertFalse(body["user"]["mustChangePassword"])
        robin_id = body["user"]["id"]
        opened = body.get("account") or {}
        self.assertEqual(opened.get("name"), "Everyday Checking")
        self.assertEqual(opened.get("type"), "checking")
        self.assertEqual(opened.get("balanceCents"), 0)

        client = test_server.Client(self.base)
        status, body, _ = client.login("robin@futurebank.test", "Robin2468")
        self.assertEqual(status, 200, body)
        data = self.overview(client)
        self.assertEqual(len(data["accounts"]), 1)
        self.assertEqual(data["accounts"][0]["name"], "Everyday Checking")
        self.assertEqual(data["accounts"][0]["type"], "checking")
        self.assertEqual(data["accounts"][0]["balanceCents"], 0)
        self.assertEqual(data["wires"], [])
        self.assertIsNone(data["cardRequest"])

        # Customers cannot open their own accounts; only the back office can.
        status, body, _ = client.request(
            "POST", "/api/customer/accounts", {"type": "checking", "name": "Robin Checking"}
        )
        self.assertEqual(status, 404, body)
        self.assertEqual(len(self.overview(client)["accounts"]), 1)

        admin = self.admin()
        status, body, _ = admin.request(
            "POST", "/api/admin/accounts",
            {"customerId": robin_id, "name": "Robin Checking", "type": "checking",
             "last4": "6104", "openingBalanceCents": 42_500},
        )
        self.assertEqual(status, 201, body)

        data = self.overview(client)
        self.assertEqual(len(data["accounts"]), 2)
        robin = next(a for a in data["accounts"] if a["name"] == "Robin Checking")
        self.assertEqual(robin["balanceCents"], 42_500)
        auto = next(a for a in data["accounts"] if a["name"] == "Everyday Checking")
        self.assertEqual(auto["balanceCents"], 0)

        status, body, _ = client.request(
            "POST", "/api/auth/register",
            {"name": "Copy", "email": "robin@futurebank.test", "password": "Robin2468"},
        )
        self.assertEqual(status, 409, body)

    def test_card_request_can_be_declined_or_withdrawn(self):
        status, body, _ = test_server.Client(self.base).request(
            "POST", "/api/auth/register",
            {"name": "Nina Okafor", "email": "nina@futurebank.test", "password": "Nina2468"},
        )
        self.assertEqual(status, 201, body)
        nina_id = body["user"]["id"]
        admin = self.admin()
        status, body, _ = admin.request(
            "POST", "/api/admin/accounts",
            {"customerId": nina_id, "name": "Nina Checking", "type": "checking",
             "last4": "4400", "openingBalanceCents": 90_000},
        )
        self.assertEqual(status, 201, body)
        nina = test_server.Client(self.base)
        status, body, _ = nina.login("nina@futurebank.test", "Nina2468")
        self.assertEqual(status, 200, body)

        status, body, _ = nina.request(
            "POST", "/api/customer/card-requests", {"cardBrand": "visa"}
        )
        self.assertEqual(status, 201, body)
        self.assertEqual(body["cardRequest"]["cardholderName"], "Nina Okafor")
        declined_id = body["cardRequest"]["id"]

        status, body, _ = admin.request(
            "POST", f"/api/admin/card-requests/{declined_id}", {"action": "decline"}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["cardRequest"]["status"], "declined")
        self.assertEqual(self.overview(nina)["cardRequest"]["status"], "declined")
        self.assertFalse(any(a["type"] == "card" for a in self.overview(nina)["accounts"]))

        status, body, _ = nina.request(
            "POST", "/api/customer/card-requests", {"cardBrand": "discover"}
        )
        self.assertEqual(status, 201, body)
        withdrawn_id = body["cardRequest"]["id"]
        status, body, _ = nina.request(
            "POST", f"/api/customer/card-requests/{withdrawn_id}/cancel"
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(self.overview(nina)["cardRequest"]["status"], "cancelled")

        # A card request needs an active account. Registration opens Everyday
        # Checking, so freeze it first to exercise the guard.
        status, body, _ = test_server.Client(self.base).request(
            "POST", "/api/auth/register",
            {"name": "Unfunded Person", "email": "unfunded@futurebank.test",
             "password": "Unfunded2468"},
        )
        self.assertEqual(status, 201, body)
        unfunded = test_server.Client(self.base)
        status, body, _ = unfunded.login("unfunded@futurebank.test", "Unfunded2468")
        self.assertEqual(status, 200, body)
        auto = self.overview(unfunded)["accounts"][0]
        self.assertEqual(auto["name"], "Everyday Checking")
        status, body, _ = admin.request(
            "POST", f"/api/admin/accounts/{auto['id']}/status", {"status": "frozen"}
        )
        self.assertEqual(status, 200, body)
        status, body, _ = unfunded.request(
            "POST", "/api/customer/card-requests", {"cardBrand": "visa"}
        )
        self.assertEqual(status, 400, body)
        self.assertIn("account is open", body["error"].lower())


class WorkerFeatureTests(WorkerHarness):
    def test_pages_static_files_headers_and_cookies(self):
        anon = urllib.request.build_opener(_NoRedirect())

        status, body, headers = raw_request(self.base, "GET", "/", opener=anon)
        self.assertEqual(status, 303)
        self.assertEqual(headers.get("Location"), "/login")
        self.assertIn("text/html", headers.get("Content-Type", ""))
        self.assertEqual(headers.get("Content-Length"), "0")
        self.assertEqual(headers.get("Cache-Control"), "no-store")

        status, body, headers = raw_request(self.base, "GET", "/login", opener=anon)
        self.assertEqual(status, 200)
        self.assertIn("Futurebank", body)
        self.assertIn("text/html", headers.get("Content-Type", ""))
        self.assertIn("charset=utf-8", headers.get("Content-Type", "").lower())
        self.assertEqual(headers.get("X-Content-Type-Options"), "nosniff")
        self.assertEqual(headers.get("Referrer-Policy"), "no-referrer")
        self.assertEqual(headers.get("X-Frame-Options"), "SAMEORIGIN")
        self.assertIn("camera=()", headers.get("Permissions-Policy", ""))
        self.assertIn("default-src 'self'", headers.get("Content-Security-Policy", ""))
        self.assertIsNone(headers.get("Strict-Transport-Security"))

        status, body, headers = raw_request(self.base, "GET", "/admin/setup", opener=anon)
        self.assertEqual(status, 303)
        self.assertEqual(headers.get("Location"), "/admin/login")

        status, body, headers = raw_request(self.base, "GET", "/admin", opener=anon)
        self.assertEqual(status, 303)
        self.assertEqual(headers.get("Location"), "/admin/login")

        status, body, headers = raw_request(self.base, "GET", "/admin.html", opener=anon)
        self.assertEqual(status, 303)
        self.assertEqual(headers.get("Location"), "/admin")

        status, body, headers = raw_request(self.base, "GET", "/app.js", opener=anon)
        self.assertEqual(status, 200)
        self.assertIn("javascript", headers.get("Content-Type", "").lower())
        self.assertIn("use strict", body)

        status, body, headers = raw_request(self.base, "HEAD", "/login", opener=anon)
        self.assertEqual(status, 200)
        self.assertIsNone(body)
        self.assertGreater(int(headers.get("Content-Length")), 0)

        status, body, headers = raw_request(self.base, "GET", "/api/health", opener=anon)
        self.assertEqual(status, 200)
        self.assertEqual(body, {"ok": True})
        self.assertIn("application/json", headers.get("Content-Type", ""))

        status, body, headers = raw_request(self.base, "GET", "/does-not-exist", opener=anon)
        self.assertEqual(status, 404)
        self.assertEqual(body, {"error": "Not found."})

        status, body, headers = raw_request(self.base, "PUT", "/api/health", opener=anon)
        self.assertEqual(status, 405)
        self.assertEqual(body, {"error": "Method not allowed."})

        status, body, headers = raw_request(self.base, "GET", "/favicon.ico", opener=anon)
        self.assertEqual(status, 204)

        admin = self.admin()
        status, body, headers = admin.request("GET", "/admin")
        self.assertEqual(status, 200)
        self.assertIn("admin", body.lower())

        customer = self.customer()
        status, body, headers = customer.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("Futurebank", body)
        customer_no_redirect = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(customer.jar), _NoRedirect()
        )
        status, body, headers = raw_request(
            self.base, "GET", "/admin", opener=customer_no_redirect
        )
        self.assertEqual(status, 303)
        self.assertEqual(headers.get("Location"), "/admin/login")

        # Plain HTTP: no HSTS and no Secure cookie flag.
        secure = test_server.Client(self.base)
        status, body, headers = secure.login("alex@futurebank.test", "Demo2468")
        self.assertEqual(status, 200, body)
        cookie = headers.get("Set-Cookie", "")
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=Strict", cookie)
        self.assertIn("Path=/", cookie)
        self.assertIn("Max-Age=604800", cookie)
        self.assertNotIn("Secure", cookie)
        self.assertIsNone(headers.get("Strict-Transport-Security"))

        # HTTPS (proxy-terminated): HSTS plus Secure cookie on login/logout.
        https = test_server.Client(self.base)
        status, body, headers = https.request(
            "POST", "/api/auth/login",
            {"email": "alex@futurebank.test", "password": "Demo2468"},
            headers={"X-Forwarded-Proto": "https"},
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(
            headers.get("Strict-Transport-Security"),
            "max-age=31536000; includeSubDomains",
        )
        cookie = headers.get("Set-Cookie", "")
        self.assertIn("Secure", cookie)
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=Strict", cookie)

        status, body, headers = https.request(
            "GET", "/login", headers={"X-Forwarded-Proto": "https"}
        )
        self.assertEqual(status, 200)
        self.assertEqual(
            headers.get("Strict-Transport-Security"),
            "max-age=31536000; includeSubDomains",
        )

        status, body, headers = https.request(
            "POST", "/api/auth/logout", {},
            headers={"X-Forwarded-Proto": "https"},
        )
        self.assertEqual(status, 200, body)
        cleared = headers.get("Set-Cookie", "")
        self.assertIn("Max-Age=0", cleared)
        self.assertIn("Secure", cleared)

        # Cross-origin writes are still blocked behind a proxy header.
        evil = self.customer()
        status, body, _ = evil.request(
            "POST", "/api/customer/payments",
            {"accountId": 1, "amountCents": 100, "kind": "pay", "counterparty": "Test", "pin": "5678"},
            headers={"Origin": "https://evil.example", "X-Forwarded-Proto": "https"},
        )
        self.assertEqual(status, 403)
        self.assertIn("Cross-origin", body["error"])

    def test_invalid_and_oversized_json_bodies(self):
        headers = {"Content-Type": "application/json", "Origin": self.base}
        status, body, _ = raw_request(self.base, "POST", "/api/auth/login", raw_body=b"{", headers=headers)
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"], "Send valid JSON.")

        status, body, _ = raw_request(self.base, "POST", "/api/auth/login", raw_body=b"[]", headers=headers)
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"], "Send a JSON object.")

        oversized = b"{" + b" " * (fb.MAX_BODY + 10) + b"}"
        status, body, _ = raw_request(
            self.base, "POST", "/api/auth/login", raw_body=oversized, headers=headers
        )
        self.assertEqual(status, 413, body)
        self.assertEqual(body["error"], "Request is too large.")

    def test_live_support_presence_typing_and_read_receipts(self):
        customer = self.customer()
        admin = self.admin()

        status, body, _ = customer.request(
            "POST", "/api/customer/support",
            {"subject": "Card question", "body": "Is my card active?"},
        )
        self.assertEqual(status, 201, body)
        ticket = body["ticket"]
        ticket_id = ticket["id"]
        self.assertEqual(ticket["typing"], {"customer": False, "support": False})
        self.assertIsNone(ticket["messages"][0]["readAt"])

        # Admin presence is live: customer sees support online.
        status, body, _ = customer.request("GET", "/api/customer/support")
        self.assertEqual(status, 200, body)
        self.assertTrue(body["online"])
        self.assertEqual(body["unread"], 0)
        listed = next(t for t in body["tickets"] if t["id"] == ticket_id)
        self.assertEqual(listed["unread"], 0)
        self.assertEqual(listed["messages"][0]["author"], "customer")

        # Admin inbox has the live ticket with one unread customer message.
        status, body, _ = admin.request("GET", "/api/admin/support")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["unread"], 1)
        inbox = next(t for t in body["tickets"] if t["id"] == ticket_id)
        self.assertEqual(inbox["ownerEmail"], "alex@futurebank.test")
        self.assertEqual(inbox["ownerName"], "Alex Morgan")
        self.assertEqual(inbox["unread"], 1)
        self.assertEqual(inbox["typing"], {"customer": False, "support": False})
        self.assertIsNone(inbox["messages"][0]["readAt"])

        # Customer typing shows up for the admin, and vice versa.
        status, body, _ = customer.request(
            "POST", f"/api/customer/support/{ticket_id}/typing", {}
        )
        self.assertEqual(status, 200, body)
        status, body, _ = admin.request("GET", "/api/admin/support")
        inbox = next(t for t in body["tickets"] if t["id"] == ticket_id)
        self.assertTrue(inbox["typing"]["customer"])
        self.assertFalse(inbox["typing"]["support"])

        status, body, _ = admin.request(
            "POST", f"/api/admin/support/{ticket_id}/typing", {}
        )
        self.assertEqual(status, 200, body)
        status, body, _ = customer.request("GET", "/api/customer/support")
        listed = next(t for t in body["tickets"] if t["id"] == ticket_id)
        self.assertTrue(listed["typing"]["support"])
        self.assertTrue(listed["typing"]["customer"])

        # Expired typing rows stop showing.
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute("UPDATE typing SET updated_at = ? WHERE ticket_id = ?", (1, ticket_id))
            conn.commit()
        finally:
            conn.close()
        status, body, _ = admin.request("GET", "/api/admin/support")
        inbox = next(t for t in body["tickets"] if t["id"] == ticket_id)
        self.assertEqual(inbox["typing"], {"customer": False, "support": False})

        # Admin reading the ticket clears the customer-message unread marker.
        status, body, _ = admin.request(
            "POST", f"/api/admin/support/{ticket_id}/read", {}
        )
        self.assertEqual(status, 200, body)
        self.assertTrue(body["readAt"])
        admin_read_at = body["readAt"]
        status, body, _ = admin.request("GET", "/api/admin/support")
        self.assertEqual(body["unread"], 0)
        inbox = next(t for t in body["tickets"] if t["id"] == ticket_id)
        self.assertEqual(inbox["unread"], 0)
        self.assertEqual(inbox["messages"][0]["readAt"], admin_read_at)

        # Admin reply arrives as a live unread message for the customer.
        status, body, _ = admin.request(
            "POST", f"/api/admin/support/{ticket_id}/reply",
            {"reply": "Your card is active and ready to use.", "status": "answered"},
        )
        self.assertEqual(status, 200, body)
        status, body, _ = customer.request("GET", "/api/customer/support")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["unread"], 1)
        listed = next(t for t in body["tickets"] if t["id"] == ticket_id)
        self.assertEqual(listed["status"], "answered")
        self.assertEqual(listed["messages"][-1]["author"], "support")
        self.assertIsNone(listed["messages"][-1]["readAt"])
        reply_at = listed["messages"][-1]["createdAt"]
        reply_text = listed["messages"][-1]["body"]
        self.assertEqual(reply_text, "Your card is active and ready to use.")

        # Customer read receipt marks the support message read.
        status, body, _ = customer.request(
            "POST", f"/api/customer/support/{ticket_id}/read", {"through": reply_at}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["readAt"], reply_at)
        status, body, _ = customer.request("GET", "/api/customer/support")
        self.assertEqual(body["unread"], 0)
        listed = next(t for t in body["tickets"] if t["id"] == ticket_id)
        self.assertIsNotNone(listed["messages"][-1]["readAt"])
        customer_before = listed["customerReadAt"]

        # A stale read-through cannot move the marker backwards.
        status, body, _ = customer.request(
            "POST", f"/api/customer/support/{ticket_id}/read",
            {"through": "2000-01-01T00:00:00.000000Z"},
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["readAt"], customer_before)

        # Customer reply reopens the live thread and shows unread to admin.
        status, body, _ = customer.request(
            "POST", f"/api/customer/support/{ticket_id}/messages",
            {"body": "Thanks, one more question.", "through": reply_at},
        )
        self.assertEqual(status, 201, body)
        self.assertEqual(body["ticket"]["status"], "open")
        self.assertEqual(body["ticket"]["messages"][-1]["author"], "customer")
        self.assertEqual(body["ticket"]["messages"][-1]["body"], "Thanks, one more question.")
        status, body, _ = admin.request("GET", "/api/admin/support")
        self.assertEqual(body["unread"], 1)
        inbox = next(t for t in body["tickets"] if t["id"] == ticket_id)
        self.assertEqual(inbox["messages"][-1]["body"], "Thanks, one more question.")
        self.assertIsNone(inbox["messages"][-1]["readAt"])
        status, body, _ = admin.request(
            "POST", f"/api/admin/support/{ticket_id}/read", {}
        )
        self.assertEqual(status, 200, body)
        status, body, _ = admin.request("GET", "/api/admin/support")
        self.assertEqual(body["unread"], 0)

        # Cross-customer support endpoints stay private; admin routes stay admin-only.
        other = test_server.Client(self.base)
        status, body, _ = other.login("priya@futurebank.test", "Priya2468")
        self.assertEqual(status, 200, body)
        for suffix in ("messages", "read", "typing"):
            payload = {"body": "Not mine."} if suffix == "messages" else {}
            status, body, _ = other.request(
                "POST", f"/api/customer/support/{ticket_id}/{suffix}", payload
            )
            self.assertEqual(status, 404, body)
        status, body, _ = customer.request(
            "POST", f"/api/admin/support/{ticket_id}/typing", {}
        )
        self.assertEqual(status, 403, body)
        status, body, _ = customer.request(
            "POST", f"/api/admin/support/{ticket_id}/read", {}
        )
        self.assertEqual(status, 403, body)

        # Customer copy stays neutral.
        data = self.overview(customer)
        copy = " ".join(
            f"{n['title']} {n['body']}" for n in data["notifications"]
        ).lower()
        for banned in ("admin", "back office", "back-office", "approv", "review", "posted", "posting"):
            self.assertNotIn(banned, copy)

        # Expired admin presence flips the customer's online indicator off.
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute(
                "UPDATE presence SET last_seen = 0 WHERE user_id IN (SELECT id FROM users WHERE role = 'admin')"
            )
            conn.commit()
        finally:
            conn.close()
        status, body, _ = customer.request("GET", "/api/customer/support")
        self.assertEqual(status, 200, body)
        self.assertFalse(body["online"])

    def test_support_ticket_categories_are_validated_and_stored(self):
        customer = self.customer()
        admin = self.admin()

        status, body, _ = customer.request(
            "POST", "/api/customer/support",
            {"subject": "Card declined", "body": "My card was declined at the pharmacy.",
             "category": "cards"},
        )
        self.assertEqual(status, 201, body)
        ticket = body["ticket"]
        self.assertEqual(ticket["category"], "cards")
        self.assertEqual(ticket["messages"][0]["author"], "customer")
        ticket_id = ticket["id"]

        # Missing category defaults to other.
        status, body, _ = customer.request(
            "POST", "/api/customer/support",
            {"subject": "General question", "body": "How do I update my address?"},
        )
        self.assertEqual(status, 201, body)
        self.assertEqual(body["ticket"]["category"], "other")

        # Case and surrounding whitespace are normalised.
        status, body, _ = customer.request(
            "POST", "/api/customer/support",
            {"subject": "Transfer question", "body": "Where is my transfer?",
             "category": "  Transfers "},
        )
        self.assertEqual(status, 201, body)
        self.assertEqual(body["ticket"]["category"], "transfers")

        for bad_category in ("crypto", 3, ["cards"]):
            status, body, _ = customer.request(
                "POST", "/api/customer/support",
                {"subject": "Bad topic", "body": "Nope.", "category": bad_category},
            )
            self.assertEqual(status, 400, body)
            self.assertEqual(body["error"], "Choose a support topic.")

        status, body, _ = customer.request("GET", "/api/customer/support")
        self.assertEqual(status, 200, body)
        listed = {t["id"]: t for t in body["tickets"]}
        self.assertEqual(listed[ticket_id]["category"], "cards")
        self.assertEqual(sum(1 for t in body["tickets"] if t["category"] == "other"), 1)
        self.assertEqual(sum(1 for t in body["tickets"] if t["category"] == "transfers"), 1)

        status, body, _ = admin.request("GET", "/api/admin/support")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["unread"], 3)
        inbox = {t["id"]: t for t in body["tickets"]}
        self.assertEqual(inbox[ticket_id]["category"], "cards")
        self.assertEqual(inbox[ticket_id]["unread"], 1)

        # Neutral notification copy for support activity.
        data = self.overview(customer)
        copy = " ".join(f"{n['title']} {n['body']}" for n in data["notifications"]).lower()
        for banned in BANNED_CUSTOMER_WORDS:
            self.assertNotIn(banned, copy)

    def test_support_faqs_list_crud_validation_and_visibility(self):
        admin = self.admin()
        customer = self.customer()
        anon = test_server.Client(self.base)

        status, body, _ = customer.request("GET", "/api/customer/support")
        self.assertEqual(status, 200, body)
        faqs = body["faqs"]
        self.assertEqual(len(faqs), 16)
        self.assertEqual(sum(1 for f in faqs if f["popular"]), 4)
        self.assertTrue(all(f["enabled"] for f in faqs))
        self.assertEqual(faqs[0]["category"], "transfers")
        self.assertEqual(faqs[0]["sortOrder"], 1)
        keys = [(-int(f["popular"]), f["sortOrder"], f["id"]) for f in faqs]
        self.assertEqual(keys, sorted(keys))
        for faq in faqs:
            self.assertIn(
                faq["category"], ("transfers", "cards", "account", "bills", "fraud", "other")
            )
            self.assertEqual(set(faq["translations"].keys()), set(FAQ_LANGUAGES))
            for entry in faq["translations"].values():
                self.assertTrue(entry["q"].strip())
                self.assertTrue(entry["a"].strip())
            text = " ".join(
                f"{e['q']} {e['a']}" for e in faq["translations"].values()
            ).lower()
            for banned in BANNED_CUSTOMER_WORDS:
                self.assertNotIn(banned, text)

        status, body, _ = anon.request("GET", "/api/admin/faqs")
        self.assertEqual(status, 401, body)
        status, body, _ = customer.request("GET", "/api/admin/faqs")
        self.assertEqual(status, 403, body)
        status, body, _ = admin.request("GET", "/api/admin/faqs")
        self.assertEqual(status, 200, body)
        self.assertEqual(len(body["faqs"]), 16)

        payload = faq_payload(category="cards", popular=True, sort_order=0)
        status, body, _ = admin.request("POST", "/api/admin/faqs", payload)
        self.assertEqual(status, 201, body)
        created = body["faq"]
        faq_id = created["id"]
        self.assertEqual(created["category"], "cards")
        self.assertTrue(created["popular"])
        self.assertTrue(created["enabled"])
        self.assertEqual(created["sortOrder"], 0)
        self.assertEqual(created["translations"], payload["translations"])
        self.assertTrue(created["createdAt"])
        self.assertTrue(created["updatedAt"])

        status, body, _ = customer.request("GET", "/api/customer/support")
        faqs = body["faqs"]
        self.assertEqual(len(faqs), 17)
        self.assertEqual(faqs[0]["id"], faq_id)
        self.assertEqual(faqs[0]["translations"]["th"], payload["translations"]["th"])
        self.assertEqual(faqs[1]["category"], "transfers")

        bad = faq_payload()
        bad["translations"].pop("th")
        status, body, _ = admin.request("POST", "/api/admin/faqs", bad)
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"], "Add the question and answer for th.")
        bad = faq_payload()
        del bad["translations"]
        status, body, _ = admin.request("POST", "/api/admin/faqs", bad)
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"], "Add the question and answer in every language.")
        bad = faq_payload()
        bad["translations"]["en"]["q"] = "   "
        status, body, _ = admin.request("POST", "/api/admin/faqs", bad)
        self.assertEqual(status, 400, body)
        self.assertIn("Question (en)", body["error"])
        bad = faq_payload()
        bad["translations"]["fr"]["a"] = ""
        status, body, _ = admin.request("POST", "/api/admin/faqs", bad)
        self.assertEqual(status, 400, body)
        self.assertIn("Answer (fr)", body["error"])
        bad = faq_payload(category="crypto")
        status, body, _ = admin.request("POST", "/api/admin/faqs", bad)
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"], "Choose a support topic.")
        bad = faq_payload(sort_order=-1)
        status, body, _ = admin.request("POST", "/api/admin/faqs", bad)
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"], "Sort order is too low.")
        bad = faq_payload()
        bad["popular"] = "yes"
        status, body, _ = admin.request("POST", "/api/admin/faqs", bad)
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"], "Popular must be true or false.")
        bad = faq_payload()
        bad["enabled"] = 1
        status, body, _ = admin.request("POST", "/api/admin/faqs", bad)
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"], "Enabled must be true or false.")

        status, body, _ = customer.request("POST", "/api/admin/faqs", faq_payload())
        self.assertEqual(status, 403, body)
        status, body, _ = customer.request(
            "PATCH", f"/api/admin/faqs/{faq_id}", {"popular": False}
        )
        self.assertEqual(status, 403, body)
        status, body, _ = customer.request("DELETE", f"/api/admin/faqs/{faq_id}")
        self.assertEqual(status, 403, body)

        status, body, _ = admin.request("PATCH", f"/api/admin/faqs/{faq_id}", {
            "category": "account", "popular": False, "sortOrder": 999, "enabled": False,
            "translations": {
                "en": {"q": "Updated English question?", "a": "Updated English answer."}
            },
        })
        self.assertEqual(status, 200, body)
        updated = body["faq"]
        self.assertEqual(updated["category"], "account")
        self.assertFalse(updated["popular"])
        self.assertEqual(updated["sortOrder"], 999)
        self.assertFalse(updated["enabled"])
        self.assertEqual(
            updated["translations"]["en"],
            {"q": "Updated English question?", "a": "Updated English answer."},
        )
        self.assertEqual(updated["translations"]["es"], payload["translations"]["es"])
        self.assertEqual(set(updated["translations"]), set(FAQ_LANGUAGES))

        status, body, _ = customer.request("GET", "/api/customer/support")
        self.assertNotIn(faq_id, [f["id"] for f in body["faqs"]])
        self.assertEqual(len(body["faqs"]), 16)
        status, body, _ = admin.request("GET", "/api/admin/faqs")
        hidden = next(f for f in body["faqs"] if f["id"] == faq_id)
        self.assertFalse(hidden["enabled"])

        status, body, _ = admin.request("PATCH", f"/api/admin/faqs/{faq_id}", {
            "translations": {"en": {"q": "", "a": "No question"}}
        })
        self.assertEqual(status, 400, body)
        self.assertIn("Question (en)", body["error"])
        status, body, _ = admin.request("GET", "/api/admin/faqs")
        unchanged = next(f for f in body["faqs"] if f["id"] == faq_id)
        self.assertEqual(unchanged["translations"]["en"]["q"], "Updated English question?")

        status, body, _ = admin.request("PATCH", f"/api/admin/faqs/{faq_id}", {
            "enabled": True, "popular": True, "sortOrder": 0
        })
        self.assertEqual(status, 200, body)
        status, body, _ = customer.request("GET", "/api/customer/support")
        self.assertEqual(body["faqs"][0]["id"], faq_id)

        status, body, _ = admin.request("DELETE", f"/api/admin/faqs/{faq_id}")
        self.assertEqual(status, 200, body)
        status, body, _ = customer.request("GET", "/api/customer/support")
        self.assertEqual(len(body["faqs"]), 16)
        self.assertNotIn(faq_id, [f["id"] for f in body["faqs"]])
        status, body, _ = admin.request("GET", "/api/admin/faqs")
        self.assertEqual(len(body["faqs"]), 16)
        status, body, _ = admin.request("DELETE", f"/api/admin/faqs/{faq_id}")
        self.assertEqual(status, 404, body)
        status, body, _ = admin.request("PATCH", f"/api/admin/faqs/{faq_id}", {"enabled": True})
        self.assertEqual(status, 404, body)

    def test_admin_security_status_regeneration_and_guards(self):
        admin = self.admin()
        customer = self.customer()
        anon = test_server.Client(self.base)

        status, body, _ = anon.request("GET", "/api/admin/security")
        self.assertEqual(status, 401, body)
        status, body, _ = anon.request(
            "POST", "/api/admin/security/recovery-codes", {"password": "Admin2468"}
        )
        self.assertEqual(status, 401, body)
        status, body, _ = customer.request("GET", "/api/admin/security")
        self.assertEqual(status, 403, body)
        status, body, _ = customer.request(
            "POST", "/api/admin/security/recovery-codes", {"password": "Admin2468"}
        )
        self.assertEqual(status, 403, body)

        status, body, _ = admin.request("GET", "/api/admin/security")
        self.assertEqual(status, 200, body)
        recovery = body["recovery"]
        self.assertEqual(recovery["total"], 8)
        self.assertEqual(recovery["remaining"], 8)
        self.assertEqual(recovery["used"], 0)
        self.assertTrue(recovery["generatedAt"])
        self.assertIsNone(recovery["lastUsedAt"])
        self.assertNotIn("recoveryCodes", body)
        original = list(self.recovery_codes)

        def hashes():
            conn = sqlite3.connect(self.db_path)
            try:
                return [row[0] for row in conn.execute(
                    "SELECT code_hash FROM admin_recovery_codes ORDER BY id"
                )]
            finally:
                conn.close()

        before_hashes = hashes()
        self.assertEqual(len(before_hashes), 8)
        self.assertEqual(len(set(before_hashes)), 8)
        for code in original:
            self.assertNotIn(code, before_hashes)
        for digest in before_hashes:
            self.assertRegex(digest, r"^[0-9a-f]{64}$")

        # Wrong or missing password leaves the codes untouched.
        status, body, _ = admin.request(
            "POST", "/api/admin/security/recovery-codes", {"password": "Wrong2468"}
        )
        self.assertEqual(status, 400, body)
        self.assertIn("password", body["error"].lower())
        status, body, _ = admin.request("POST", "/api/admin/security/recovery-codes", {})
        self.assertEqual(status, 400, body)
        self.assertEqual(hashes(), before_hashes)

        status, body, _ = admin.request(
            "POST", "/api/admin/security/recovery-codes", {"password": "Admin2468"}
        )
        self.assertEqual(status, 200, body)
        new_codes = body["recoveryCodes"]
        self.assertEqual(len(new_codes), 8)
        self.assertEqual(len(set(new_codes)), 8)
        self.assertTrue(set(new_codes).isdisjoint(set(original)))
        self.assertEqual(body["recovery"]["total"], 8)
        self.assertEqual(body["recovery"]["remaining"], 8)
        self.assertEqual(body["recovery"]["used"], 0)
        self.assertTrue(body["recovery"]["generatedAt"])

        after_hashes = hashes()
        self.assertEqual(len(after_hashes), 8)
        self.assertEqual(len(set(after_hashes)), 8)
        self.assertTrue(set(after_hashes).isdisjoint(set(before_hashes)))
        for code in original + new_codes:
            self.assertNotIn(code, after_hashes)

        # Every previous code is disabled immediately.
        status, body, _ = anon.request("POST", "/api/auth/admin-recover", {
            "email": "admin@futurebank.test", "code": original[0], "newPassword": "Recovered2468"
        })
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"], "That email or recovery code is not valid.")
        status, body, _ = admin.request("GET", "/api/admin/security")
        self.assertEqual(body["recovery"]["remaining"], 8)
        self.assertEqual(body["recovery"]["used"], 0)

    def test_admin_recovery_code_reset_flow(self):
        admin_session = self.admin()
        anon = test_server.Client(self.base)
        code = self.recovery_codes[0]

        # Wrong code and wrong email return the same generic error and do not
        # consume a code.
        status, body, _ = anon.request("POST", "/api/auth/admin-recover", {
            "email": "admin@futurebank.test", "code": "FB-AAAA-AAAA",
            "newPassword": "Recovered2468",
        })
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"], "That email or recovery code is not valid.")
        status, body, _ = anon.request("POST", "/api/auth/admin-recover", {
            "email": "alex@futurebank.test", "code": code, "newPassword": "Recovered2468",
        })
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"], "That email or recovery code is not valid.")
        status, body, _ = anon.request("POST", "/api/auth/admin-recover", {
            "email": "admin@futurebank.test", "code": code, "newPassword": "weak",
        })
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"], "Use at least 8 characters.")
        status, body, _ = anon.request(
            "POST", "/api/auth/admin-recover",
            {"email": "admin@futurebank.test", "code": code},
        )
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"], "Enter a new password.")
        status, body, _ = admin_session.request("GET", "/api/admin/security")
        self.assertEqual(body["recovery"]["remaining"], 8)

        # Lowercase + whitespace is normalised and the code works once.
        messy = "  " + code.lower().replace("-", " - ") + "  "
        status, body, _ = anon.request("POST", "/api/auth/admin-recover", {
            "email": "admin@futurebank.test", "code": messy, "newPassword": "Recovered2468",
        })
        self.assertEqual(status, 200, body)
        self.assertTrue(body["ok"])
        self.assertEqual(body["redirect"], "/admin/login")

        # Existing sessions are revoked and the old password is gone.
        status, body, _ = admin_session.request("GET", "/api/admin/security")
        self.assertEqual(status, 401, body)
        old = test_server.Client(self.base)
        status, body, _ = old.login("admin@futurebank.test", "Admin2468")
        self.assertEqual(status, 401, body)
        fresh = test_server.Client(self.base)
        status, body, _ = fresh.login("admin@futurebank.test", "Recovered2468")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["user"]["role"], "admin")

        status, body, _ = fresh.request("GET", "/api/admin/security")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["recovery"]["remaining"], 7)
        self.assertEqual(body["recovery"]["used"], 1)
        self.assertTrue(body["recovery"]["lastUsedAt"])

        # The used code cannot be replayed.
        replay = test_server.Client(self.base)
        status, body, _ = replay.request("POST", "/api/auth/admin-recover", {
            "email": "admin@futurebank.test", "code": code, "newPassword": "Another2468",
        })
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"], "That email or recovery code is not valid.")
        status, body, _ = fresh.request("GET", "/api/admin/security")
        self.assertEqual(body["recovery"]["remaining"], 7)

        # Another unused code still works and drops the remaining count again.
        second = test_server.Client(self.base)
        status, body, _ = second.request("POST", "/api/auth/admin-recover", {
            "email": "admin@futurebank.test", "code": self.recovery_codes[1],
            "newPassword": "Second2469",
        })
        self.assertEqual(status, 200, body)
        status, body, _ = fresh.request("GET", "/api/admin/security")
        self.assertEqual(status, 401, body)
        third = test_server.Client(self.base)
        status, body, _ = third.login("admin@futurebank.test", "Second2469")
        self.assertEqual(status, 200, body)
        status, body, _ = third.request("GET", "/api/admin/security")
        self.assertEqual(body["recovery"]["remaining"], 6)
        self.assertEqual(body["recovery"]["used"], 2)

    def test_customer_copy_light_theme_and_support_markup(self):
        anon = urllib.request.build_opener(_NoRedirect())

        status, body, headers = raw_request(self.base, "GET", "/login", opener=anon)
        self.assertEqual(status, 200)
        self.assertIn('name="theme-color" content="#f3f7fc"', body)
        self.assertIn('id="recoverForm"', body)
        self.assertIn('id="authNotice"', body)
        self.assertIn('name="code"', body)
        self.assertIn("FB-XXXX-XXXX", body)
        self.assertNotIn("Opening balance", body)
        self.assertNotIn("Admin email", body)

        status, body, headers = raw_request(self.base, "GET", "/signup", opener=anon)
        self.assertEqual(status, 200)
        self.assertIn("Everyday Checking", body)
        self.assertIn("$0.00", body)
        self.assertNotIn("Opening balance", body)
        self.assertIn('name="theme-color" content="#f3f7fc"', body)

        status, body, headers = raw_request(self.base, "GET", "/admin/login", opener=anon)
        self.assertEqual(status, 200)
        self.assertIn('id="recoverForm"', body)

        customer = self.customer()
        status, body, headers = customer.request("GET", "/")
        self.assertEqual(status, 200)
        for marker in (
            'id="supportOverlay"', 'id="supportCenterScreen"', 'id="supportChatScreen"',
            'id="supportCatSheet"', 'id="supportFaqList"', 'id="supportFaqTabs"',
            'id="supportChatForm"', 'id="supportChatInput"', 'id="chatFab"',
            'id="screen-more"', 'id="hideBalancesToggle"', 'id="activityAlertsToggle"',
            'id="signOutBtn"',
        ):
            self.assertIn(marker, body)
        self.assertIn('name="theme-color" content="#f3f7fc"', body)
        self.assertNotIn("Opening balance", body)
        self.assertNotIn("prefers-color-scheme", body.lower())

        admin = self.admin()
        status, body, headers = admin.request("GET", "/admin")
        self.assertEqual(status, 200)
        for marker in (
            'id="view-faqs"', 'id="view-security"', 'id="supportCategoryFilter"',
            'id="faqList"', 'id="recoveryForm"', 'id="newFaqBtn"',
        ):
            self.assertIn(marker, body)
        self.assertIn('name="theme-color" content="#f3f6fb"', body)

        for path in ("/styles.css", "/auth.css", "/admin.css"):
            status, text, _ = raw_request(self.base, "GET", path, opener=anon)
            self.assertEqual(status, 200)
            lower = text.lower()
            self.assertNotIn("prefers-color-scheme", lower)
            self.assertNotIn("color-scheme: dark", lower)
            self.assertNotIn("data-theme", lower)

        # The temporary support preview is retired once the real support UI
        # ships; its page, markup and script must no longer be reachable.
        for path in ("/support-preview", "/support-preview.html", "/support-preview.js"):
            status, _, _ = raw_request(self.base, "GET", path, opener=anon)
            self.assertEqual(status, 404, path)

    def test_concurrent_approval_of_same_request_applies_once(self):
        customer = self.customer()
        admin1 = self.admin()
        admin2 = self.admin()
        checking = self.find_account(self.overview(customer), "Everyday Checking")
        start = checking["balanceCents"]

        status, body, _ = customer.request(
            "POST", "/api/customer/payments",
            {"accountId": checking["id"], "amountCents": 2_500, "kind": "pay",
             "counterparty": "City Power", "pin": "5678"},
        )
        self.assertEqual(status, 200, body)
        status, body, _ = admin1.request("GET", "/api/admin/money-requests")
        request = next(
            r for r in body["moneyRequests"]
            if r["status"] == "pending" and r["kind"] == "payment" and r["amountCents"] == 2_500
        )

        barrier = threading.Barrier(2)
        results = [None, None]

        def decide(index, client):
            barrier.wait()
            results[index] = client.request(
                "POST", f"/api/admin/money-requests/{request['id']}", {"action": "approve"}
            )

        t1 = threading.Thread(target=decide, args=(0, admin1))
        t2 = threading.Thread(target=decide, args=(1, admin2))
        t1.start()
        t2.start()
        t1.join(timeout=10)
        t2.join(timeout=10)
        self.assertFalse(t1.is_alive())
        self.assertFalse(t2.is_alive())

        codes = sorted(result[0] for result in results)
        self.assertEqual(codes, [200, 400], results)
        success = next(r for r in results if r[0] == 200)
        self.assertEqual(success[1]["moneyRequest"]["status"], "completed")
        failed = next(r for r in results if r[0] == 400)
        self.assertIn("already been decided", failed[1]["error"])

        data = self.overview(customer)
        refreshed = self.find_account(data, "Everyday Checking")
        self.assertEqual(refreshed["balanceCents"], start - 2_500)
        self.assertEqual(refreshed["heldCents"], 0)
        matching = [
            t for t in data["transactions"]
            if t["counterparty"] == "City Power" and t["amountCents"] == -2_500
        ]
        self.assertEqual(len(matching), 1)
        self.assertEqual(matching[0]["status"], "completed")

    def test_concurrent_approvals_cannot_overdraw_account(self):
        customer = self.customer()
        admin1 = self.admin()
        admin2 = self.admin()
        data = self.overview(customer)
        checking = self.find_account(data, "Everyday Checking")
        start = checking["balanceCents"]
        self.assertGreater(start, 600_000)

        # Seed two pending payment requests that are each affordable alone but
        # not together, so only one concurrent approval may succeed.
        now = "2026-12-21T12:00:00Z"
        conn = sqlite3.connect(self.db_path)
        try:
            ids = []
            for label, amount in (("Merchant A", 600_000), ("Merchant B", 600_000)):
                cur = conn.execute(
                    "INSERT INTO transactions (account_id, description, category, amount_cents, "
                    "status, occurred_at, reference, counterparty, created_by, created_at) "
                    "VALUES (?, ?, 'Bills', ?, 'pending', ?, ?, ?, ?, ?)",
                    (checking["id"], f"Payment to {label}", -amount, now,
                     f"FB-TEST-{label[-1]}", label, self.alex_id, now),
                )
                txn_id = cur.lastrowid
                cur = conn.execute(
                    "INSERT INTO money_requests (user_id, kind, account_id, amount_cents, description, "
                    "category, counterparty, status, transaction_id, reference, created_at) "
                    "VALUES (?, 'payment', ?, ?, ?, 'Bills', ?, 'pending', ?, ?, ?)",
                    (self.alex_id, checking["id"], amount, f"Payment to {label}", label,
                     txn_id, f"FB-TEST-{label[-1]}", now),
                )
                ids.append(cur.lastrowid)
            conn.commit()
        finally:
            conn.close()

        barrier = threading.Barrier(2)
        results = [None, None]

        def approve(index, client, request_id):
            barrier.wait()
            results[index] = client.request(
                "POST", f"/api/admin/money-requests/{request_id}", {"action": "approve"}
            )

        t1 = threading.Thread(target=approve, args=(0, admin1, ids[0]))
        t2 = threading.Thread(target=approve, args=(1, admin2, ids[1]))
        t1.start()
        t2.start()
        t1.join(timeout=10)
        t2.join(timeout=10)
        self.assertFalse(t1.is_alive())
        self.assertFalse(t2.is_alive())

        codes = sorted(result[0] for result in results)
        self.assertEqual(codes, [200, 400], results)
        failed = next(r for r in results if r[0] == 400)
        self.assertIn("not have enough money", failed[1]["error"])

        after = self.overview(customer)
        refreshed = self.find_account(after, "Everyday Checking")
        self.assertEqual(refreshed["balanceCents"], start - 600_000)
        status, body, _ = admin1.request("GET", "/api/admin/money-requests")
        statuses = sorted(
            r["status"] for r in body["moneyRequests"]
            if r["id"] in ids
        )
        self.assertEqual(statuses, ["completed", "pending"])
        completed_txns = [
            t for t in after["transactions"]
            if t["counterparty"] in ("Merchant A", "Merchant B")
            and t["status"] == "completed"
        ]
        self.assertEqual(len(completed_txns), 1)

    def test_concurrent_approve_and_decline_leave_consistent_state(self):
        customer = self.customer()
        admin1 = self.admin()
        admin2 = self.admin()
        checking = self.find_account(self.overview(customer), "Everyday Checking")
        start = checking["balanceCents"]

        status, body, _ = customer.request(
            "POST", "/api/customer/payments",
            {"accountId": checking["id"], "amountCents": 5_000, "kind": "pay",
             "counterparty": "Metro Water", "pin": "5678"},
        )
        self.assertEqual(status, 200, body)
        status, body, _ = admin1.request("GET", "/api/admin/money-requests")
        request = next(
            r for r in body["moneyRequests"]
            if r["status"] == "pending" and r["kind"] == "payment" and r["amountCents"] == 5_000
        )

        barrier = threading.Barrier(2)
        results = [None, None]

        def decide(index, client, action):
            barrier.wait()
            results[index] = client.request(
                "POST", f"/api/admin/money-requests/{request['id']}", {"action": action}
            )

        t1 = threading.Thread(target=decide, args=(0, admin1, "approve"))
        t2 = threading.Thread(target=decide, args=(1, admin2, "decline"))
        t1.start()
        t2.start()
        t1.join(timeout=10)
        t2.join(timeout=10)
        self.assertFalse(t1.is_alive())
        self.assertFalse(t2.is_alive())

        codes = sorted(result[0] for result in results)
        self.assertEqual(codes, [200, 400], results)
        winner = next(r for r in results if r[0] == 200)[1]["moneyRequest"]["status"]
        self.assertIn(winner, ("completed", "declined"))

        after = self.overview(customer)
        refreshed = self.find_account(after, "Everyday Checking")
        self.assertEqual(refreshed["heldCents"], 0)
        pending = [
            t for t in after["transactions"]
            if t["counterparty"] == "Metro Water" and t["status"] == "pending"
        ]
        self.assertEqual(pending, [])
        if winner == "completed":
            self.assertEqual(refreshed["balanceCents"], start - 5_000)
            self.assertTrue(any(
                t["counterparty"] == "Metro Water" and t["status"] == "completed"
                for t in after["transactions"]
            ))
        else:
            self.assertEqual(refreshed["balanceCents"], start)
            self.assertFalse(any(
                t["counterparty"] == "Metro Water" for t in after["transactions"]
            ))
            self.assertTrue(any(
                n["title"] == "Payment not completed" for n in after["notifications"]
            ))

    def test_migration_schema_supports_support_and_race_guards(self):
        conn = sqlite3.connect(self.db_path)
        try:
            tables = {
                row[0] for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                )
            }
            for table in (
                "presence", "typing", "login_failures", "support_messages", "support_replies",
                "admin_recovery_codes", "support_faqs",
            ):
                self.assertIn(table, tables)
            support_columns = {
                row[1] for row in conn.execute("PRAGMA table_info(support_messages)")
            }
            self.assertIn("category", support_columns)
            indexes = {
                row[1] for row in conn.execute("PRAGMA index_list(users)")
            }
            self.assertIn("idx_users_single_admin", indexes)
            index_sql = conn.execute(
                "SELECT sql FROM sqlite_master WHERE type = 'index' "
                "AND name = 'idx_users_single_admin'"
            ).fetchone()[0]
            self.assertIn("UNIQUE", index_sql.upper())
            self.assertIn("WHERE role = 'admin'", index_sql)
            for table in ("wire_requests", "card_requests", "loans", "deposits", "money_requests"):
                columns = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
                self.assertIn("decision_token", columns)
            seeded_faqs = conn.execute("SELECT COUNT(*) FROM support_faqs").fetchone()[0]
            self.assertEqual(seeded_faqs, 16)
            mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
            self.assertEqual(str(mode).lower(), "delete")
        finally:
            conn.close()


class FreshWorkerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "fresh-worker.db"
        self.worker = WorkerProcess(self.db_path)
        self.worker.start()
        self.base = f"http://127.0.0.1:{self.worker.port}"
        self.anon = urllib.request.build_opener(_NoRedirect())

    def tearDown(self):
        self.worker.stop()
        self.tmp.cleanup()

    def _query(self, sql, params=()):
        conn = sqlite3.connect(self.db_path)
        try:
            return conn.execute(sql, params).fetchall()
        finally:
            conn.close()

    def test_setup_claims_once_returns_eight_hashed_codes_and_retires(self):
        # Before the first admin exists, the setup page is live and admin
        # login redirects to it.
        status, body, headers = raw_request(self.base, "GET", "/admin/setup", opener=self.anon)
        self.assertEqual(status, 200)
        self.assertIn('id="setupForm"', body)
        self.assertIn('id="recoveryBlock"', body)
        self.assertIn("8 single-use recovery codes", body)
        self.assertIn('name="theme-color" content="#f3f7fc"', body)
        self.assertNotIn("Opening balance", body)

        status, body, headers = raw_request(self.base, "GET", "/admin/login", opener=self.anon)
        self.assertEqual(status, 303)
        self.assertEqual(headers.get("Location"), "/admin/setup")

        # Setup creates the only admin and returns 8 single-use codes once.
        client = test_server.Client(self.base)
        status, body, _ = client.request(
            "POST", "/api/auth/setup-admin",
            {"name": "Morgan Hale", "email": "admin@futurebank.test",
             "phone": "+1 (555) 010-2200", "password": "Admin2468"},
        )
        self.assertEqual(status, 201, body)
        self.assertEqual(body["user"]["role"], "admin")
        self.assertEqual(body["redirect"], "/admin")
        codes = body.get("recoveryCodes") or []
        self.assertEqual(len(codes), 8)
        self.assertEqual(len(set(codes)), 8)
        alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        for code in codes:
            self.assertRegex(code, rf"^FB-[{alphabet}]{{4}}-[{alphabet}]{{4}}$")

        admins = self._query("SELECT id, role FROM users WHERE role = 'admin'")
        self.assertEqual(len(admins), 1)
        admin_id = admins[0][0]
        rows = self._query(
            "SELECT code_hash, used_at, user_id FROM admin_recovery_codes ORDER BY id"
        )
        self.assertEqual(len(rows), 8)
        self.assertTrue(all(row[2] == admin_id for row in rows))
        self.assertTrue(all(row[1] is None for row in rows))
        hashes = {row[0] for row in rows}
        self.assertEqual(len(hashes), 8)
        self.assertTrue(hashes.isdisjoint(set(codes)))
        for digest in hashes:
            self.assertRegex(digest, r"^[0-9a-f]{64}$")

        # The database itself refuses a second administrator.
        conn = sqlite3.connect(self.db_path)
        try:
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute(
                    "INSERT INTO users (name, email, phone, role, status, password_hash, "
                    "must_change_password, created_at) VALUES (?, ?, '', 'admin', 'active', ?, 0, ?)",
                    ("Second Admin", "second@futurebank.test", "x", "2026-01-01T00:00:00Z"),
                )
            conn.rollback()
        finally:
            conn.close()

        # Setup is retired after the claim.
        status, body, _ = test_server.Client(self.base).request(
            "POST", "/api/auth/setup-admin",
            {"name": "Second Admin", "email": "second@futurebank.test",
             "password": "Second2468"},
        )
        self.assertEqual(status, 409, body)
        self.assertIn("already exists", body["error"].lower())
        status, body, headers = raw_request(self.base, "GET", "/admin/setup", opener=self.anon)
        self.assertEqual(status, 303)
        self.assertEqual(headers.get("Location"), "/admin/login")
        status, body, headers = raw_request(self.base, "GET", "/admin/login", opener=self.anon)
        self.assertEqual(status, 200)
        self.assertIn('id="recoverForm"', body)
        status, body, _ = raw_request(self.base, "GET", "/admin-setup.html", opener=self.anon)
        self.assertEqual(status, 404)

        # The setup session is signed in; codes are never returned again by
        # read endpoints, only when newly generated.
        status, body, _ = client.request("GET", "/api/admin/security")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["recovery"]["total"], 8)
        self.assertEqual(body["recovery"]["remaining"], 8)
        self.assertNotIn("recoveryCodes", body)
        status, body, _ = client.request(
            "POST", "/api/admin/security/recovery-codes", {"password": "Admin2468"}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(len(body["recoveryCodes"]), 8)
        self.assertEqual(len(self._query("SELECT id FROM admin_recovery_codes")), 8)

    def test_concurrent_setup_creates_only_one_admin(self):
        barrier = threading.Barrier(2)
        results = [None, None]

        def claim(index, email, password):
            client = test_server.Client(self.base)
            barrier.wait()
            results[index] = client.request(
                "POST", "/api/auth/setup-admin",
                {"name": f"Admin {index}", "email": email, "password": password},
            )

        t1 = threading.Thread(
            target=claim, args=(0, "first@futurebank.test", "First2468")
        )
        t2 = threading.Thread(
            target=claim, args=(1, "second@futurebank.test", "Second2468")
        )
        t1.start()
        t2.start()
        t1.join(timeout=20)
        t2.join(timeout=20)
        self.assertFalse(t1.is_alive())
        self.assertFalse(t2.is_alive())

        statuses = sorted(result[0] for result in results)
        self.assertEqual(statuses, [201, 409], results)
        winner = next(result for result in results if result[0] == 201)
        loser = next(result for result in results if result[0] == 409)
        self.assertEqual(len(winner[1].get("recoveryCodes") or []), 8)
        self.assertIn("already exists", loser[1]["error"].lower())

        self.assertEqual(
            self._query("SELECT COUNT(*) FROM users WHERE role = 'admin'")[0][0], 1
        )
        self.assertEqual(
            self._query("SELECT COUNT(*) FROM admin_recovery_codes")[0][0], 8
        )


if __name__ == "__main__":
    unittest.main()
