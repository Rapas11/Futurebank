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
             "password": "Secure2468"},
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
        status, body, _ = client.login("alex@futurebank.test", "Secure2468")
        self.assertEqual(status, 200, body)
        self.set_pin(client)
        return client

    def set_pin(self, client, password="Secure2468", pin="5678"):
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
        status, body, _ = client.login("alex@futurebank.test", "Secure2468")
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
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers.get("Content-Type", ""))
        self.assertIn("Open an account", body)
        self.assertIn("home-hero", body)
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        self.assertIn("default-src 'self'", headers.get("Content-Security-Policy", ""))

        status, body, headers = raw_request(self.base, "GET", "/home.css", opener=anon)
        self.assertEqual(status, 200)
        self.assertIn("text/css", headers.get("Content-Type", ""))
        self.assertIn('html[data-theme="dark"]', body)

        status, theme_js, headers = raw_request(self.base, "GET", "/theme.js", opener=anon)
        self.assertEqual(status, 200)
        self.assertIn("javascript", headers.get("Content-Type", "").lower())
        for marker in ("fb-theme", "prefers-color-scheme", "data-theme", "localStorage"):
            self.assertIn(marker, theme_js)

        status, editorial_css, headers = raw_request(self.base, "GET", "/editorial.css", opener=anon)
        self.assertEqual(status, 200)
        self.assertIn("text/css", headers.get("Content-Type", ""))
        self.assertIn('html[data-theme="dark"]', editorial_css)
        self.assertIn("color-scheme: dark", editorial_css)
        self.assertIn("@font-face", editorial_css)

        for font in (
            "/fonts/dm-sans-latin.woff2",
            "/fonts/dm-sans-latin-ext.woff2",
            "/fonts/instrument-serif-normal-latin.woff2",
            "/fonts/instrument-serif-normal-latin-ext.woff2",
            "/fonts/instrument-serif-italic-latin.woff2",
            "/fonts/instrument-serif-italic-latin-ext.woff2",
        ):
            status, _, headers = raw_request(self.base, "GET", font, opener=anon)
            self.assertEqual(status, 200, font)
            self.assertIn("font/woff2", headers.get("Content-Type", ""), font)

        status, body, headers = raw_request(self.base, "GET", "/home.html", opener=anon)
        self.assertEqual(status, 200)
        self.assertIn("home-hero", body)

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
        status, body, headers = secure.login("alex@futurebank.test", "Secure2468")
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
            {"email": "alex@futurebank.test", "password": "Secure2468"},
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
        self.assertIn('name="theme-color" content="#F8F6F0"', body)
        self.assertIn('name="color-scheme" content="light dark"', body)
        self.assertIn('src="/theme.js"', body)
        self.assertIn('href="/editorial.css"', body)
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
        self.assertIn('name="theme-color" content="#F8F6F0"', body)
        self.assertIn('src="/theme.js"', body)
        self.assertIn('href="/editorial.css"', body)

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
        self.assertIn('name="theme-color" content="#F8F6F0"', body)
        self.assertIn('src="/theme.js"', body)
        self.assertIn('href="/editorial.css"', body)
        self.assertNotIn("Opening balance", body)

        admin = self.admin()
        status, body, headers = admin.request("GET", "/admin")
        self.assertEqual(status, 200)
        for marker in (
            'id="view-faqs"', 'id="view-security"', 'id="supportCategoryFilter"',
            'id="faqList"', 'id="recoveryForm"', 'id="newFaqBtn"',
        ):
            self.assertIn(marker, body)
        self.assertIn('name="theme-color" content="#F8F6F0"', body)
        self.assertIn('src="/theme.js"', body)
        self.assertIn('href="/editorial.css"', body)

        for path in ("/styles.css", "/admin.css", "/home.css"):
            status, text, _ = raw_request(self.base, "GET", path, opener=anon)
            self.assertEqual(status, 200, path)
            self.assertIn('html[data-theme="dark"]', text, path)

        status, auth_css, _ = raw_request(self.base, "GET", "/auth.css", opener=anon)
        self.assertEqual(status, 200)
        for token in ("var(--paper)", "var(--ink)", "var(--surface-2)", "var(--sans)"):
            self.assertIn(token, auth_css)

        status, theme_js, _ = raw_request(self.base, "GET", "/theme.js", opener=anon)
        self.assertEqual(status, 200)
        self.assertIn("prefers-color-scheme", theme_js)
        self.assertIn("fb-theme", theme_js)

        status, editorial_css, _ = raw_request(self.base, "GET", "/editorial.css", opener=anon)
        self.assertEqual(status, 200)
        self.assertIn("color-scheme: dark", editorial_css)
        self.assertIn(".woff2", editorial_css)

        # The temporary support preview is retired once the real support UI
        # ships; its page, markup and script must no longer be reachable.
        for path in ("/support-preview", "/support-preview.html", "/support-preview.js"):
            status, _, _ = raw_request(self.base, "GET", path, opener=anon)
            self.assertEqual(status, 404, path)

    def test_public_homepage_markup_and_role_redirects(self):
        anon = urllib.request.build_opener(_NoRedirect())

        status, body, headers = raw_request(self.base, "GET", "/", opener=anon)
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers.get("Content-Type", ""))
        self.assertIn("charset=utf-8", headers.get("Content-Type", "").lower())
        self.assertIn('name="theme-color" content="#F8F6F0"', body)
        self.assertIn('name="color-scheme" content="light dark"', body)
        self.assertIn('src="/theme.js"', body)
        self.assertIn('href="/editorial.css"', body)
        for marker in (
            "home-hero", "home-trust", "home-features", "home-checklist",
            "home-footer", "Open an account", "Sign in to Futurebank",
            "Everyday Checking", "High-Yield Savings", "Privacy Policy",
            "Terms of Service", "Electronic Communications", "Accessibility",
            "Fee Schedule", "App Store", "Google Play", "Live chat in the app",
            "support@futurebank.com", "+1 (800) 555-0142", "/home.css",
        ):
            self.assertIn(marker, body)
        lower = body.lower()
        for banned in BANNED_CUSTOMER_WORDS + ("demo",):
            self.assertNotIn(banned, lower, f"banned homepage word {banned!r}")

        status, css, headers = raw_request(self.base, "GET", "/home.css", opener=anon)
        self.assertEqual(status, 200)
        self.assertIn("text/css", headers.get("Content-Type", ""))
        self.assertIn('html[data-theme="dark"]', css)
        self.assertIn("home-hero", css)

        status, direct, headers = raw_request(self.base, "GET", "/home.html", opener=anon)
        self.assertEqual(status, 200)
        self.assertIn("home-hero", direct)
        self.assertNotIn("supportOverlay", direct)

        admin = self.admin()
        admin_no_redirect = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(admin.jar), _NoRedirect()
        )
        for path in ("/", "/home.html"):
            status, _, headers = raw_request(
                self.base, "GET", path, opener=admin_no_redirect
            )
            self.assertEqual(status, 303, path)
            self.assertEqual(headers.get("Location"), "/admin", path)

        customer = self.customer()
        customer_no_redirect = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(customer.jar), _NoRedirect()
        )
        status, body, _ = raw_request(self.base, "GET", "/", opener=customer_no_redirect)
        self.assertEqual(status, 200)
        self.assertIn('id="supportOverlay"', body)
        self.assertNotIn("home-hero", body)

        status, _, headers = raw_request(
            self.base, "GET", "/home.html", opener=customer_no_redirect
        )
        self.assertEqual(status, 303)
        self.assertEqual(headers.get("Location"), "/")

    def test_streamlined_ux_plan_budget_profile_alerts_and_chat_markup(self):
        anon = urllib.request.build_opener(_NoRedirect())
        customer = self.customer()

        status, html, _ = customer.request("GET", "/")
        self.assertEqual(status, 200)
        for marker in (
            'id="screen-home"', 'id="screen-card"', 'id="screen-pay"',
            'id="screen-more"', 'id="screen-invest"', 'id="screen-plan"',
            'id="cardBody"', 'id="moreTitle"', 'id="signOutBtn"',
            'id="homeCardShowcase"', 'class="home-segment"',
            'role="group" aria-label="Explore your money"',
            'data-home-jump="spending"', 'data-home-jump="accounts"',
            'data-home-jump="invest"', 'aria-pressed="true"',
            'id="recentTransactionsPanel"', 'id="investTeaser"',
            'id="accountsPanel"', 'id="spendingPanel"',
            'Recent transactions', 'Explore Investments',
            'Real Estate Trust', 'Tech Stocks Portfolio',
            'Crypto Growth Fund', 'Balanced Income Fund',
            'class="tab is-active" data-screen="home"',
            'class="tab" data-screen="card"',
            'class="tab" data-screen="pay"',
            'class="tab" data-screen="more"',
            'class="rail__item" type="button" data-screen="card"',
            'class="rail__item" type="button" data-screen="pay"',
            'class="rail__item" type="button" data-screen="more"',
            'id="supportChatFile"', 'id="supportHandoffBtn"',
            'id="supportAttachPreview"', 'id="supportChatForm"',
            'id="supportChatInput"', 'data-support-handoff',
            'accept="image/jpeg,image/png,image/webp,application/pdf"',
        ):
            self.assertIn(marker, html)
        self.assertNotIn("screen-offers", html)
        self.assertNotIn('data-screen="offers"', html)
        self.assertNotIn(">Offers<", html)
        self.assertNotIn('data-screen="plan"', html.split('<nav class="tabs"', 1)[1])

        status, app_js, _ = raw_request(self.base, "GET", "/app.js", opener=anon)
        self.assertEqual(status, 200)
        for marker in (
            "body.dataset.screen = name",
            "body.classList.toggle('screen-more', name === 'more')",
            "top.setAttribute('aria-hidden', String(name === 'more'))",
            "tab.setAttribute('aria-current', 'page')",
            "screen.classList.toggle('is-active', active)",
            "screen.setAttribute('aria-hidden', String(!active))",
            "/api/customer/investment-wallet/funding-session",
            "/api/customer/investment-wallet/funding-session/cancel",
            "/api/customer/investment-wallet/fund",
            "data-action=\"refresh-funding-session\"",
            "data-action=\"copy-funding\"",
            "data-action=\"cancel-funding-session\"",
            "I have made the transfer",
            "Cancel transaction",
            "data-form=\"invest-fund\"",
            'name="sessionId" value="${session.id}"',
            'name="senderName"',
            'name="senderBank"',
            'id="fundingCountdown"',
            "loadFundingSession(true)",
            "stopFundingTimer()",
            "data-home-jump",
            "jumpHomeSection",
            "if (nav && nav !== body)",
            "cardVisualHtml(card)",
            "fundingCopyButton",
            "requirePin(form, data)",
            'id="budgetCategoryPick"',
            'list="budgetCategories"',
            'data-form="budget"',
            'data-action="edit-budget"',
            "openSheet('budget-form', { editCategory: category",
            "Update budget",
            "budgetCategoryPick",
            "profile-sheet",
            "profile-section--photo",
            "profile-section__title",
            'data-form="profile"',
            "alerts-sheet",
            'data-action="read-notifications"',
            "Mark read",
            "card-visual--amex-blue",
            "card-visual__wordmark",
            "'AMEX'",
            "msg--agent${isAuto ? ' msg--auto' : ' msg--human'}",
            "msg msg--user",
            "i-user-check",
            "supportAssistant",
            "supportAgent",
            "supportHandoff",
            "data-support-handoff",
            "setSupportAttachment",
            "supportChatFile",
            "attachmentPayload",
            "FileReader",
        ):
            self.assertIn(marker, app_js)
        self.assertNotIn("Alerts come from your real account activity on this server.", app_js)

        status, css, _ = raw_request(self.base, "GET", "/styles.css", opener=anon)
        self.assertEqual(status, 200)
        for marker in (
            "body.screen-more .top { display: none; }",
            ".tabs { grid-template-columns: repeat(4, minmax(0, 1fr)); }",
            "#screen-home.is-active",
            "#screen-card.is-active",
            ".funding-sheet",
            ".funding-details",
            ".funding-ref",
            ".funding-countdown",
            ".sheet.sheet--funding",
            ".sheet--funding",
            ".funding-copy",
            ".sheet--funding .funding-cancel",
            ".home-card",
            ".home-segment",
            ".home-segment__btn",
            ".panel.panel--txns",
            ".plan-card__icon",
            ".card-visual--visa",
            ".card-visual--mastercard",
            ".card-visual--discover",
            ".card-visual--other",
            ".profile-section + .profile-section { border-top: 1px solid var(--line-soft); }",
            ".sheet__title { overflow: visible; white-space: normal; overflow-wrap: anywhere; }",
            ".alerts-sheet",
            ".card-visual--amex.card-visual--amex-blue",
            ".card-visual__wordmark",
            ".support-chat-messages .msg--user { justify-self: end",
            ".support-chat-messages .msg--agent { justify-self: start",
            ".msg--human .msg-role",
            ".composer-field { flex: 1 1 0; min-width: 0; }",
            ".composer-attach",
            ".chat-handoff-btn",
            ".chat-fab { bottom: calc(90px + env(safe-area-inset-bottom, 0px)); }",
        ):
            self.assertIn(marker, css)

        status, admin_js, _ = raw_request(self.base, "GET", "/admin.js", opener=anon)
        self.assertEqual(status, 200)
        for marker in (
            "submitFundingDetails",
            "PLAN_ICONS",
            "name=\"icon\"",
            "state.accountCustomers = data.customers || []",
            "toggle-account-group",
            "autofill-account",
            "data-form=\"autofill\"",
            "Last year", "Last 3 years", "Last 5 years", "Last 10 years",
            "transactionsCreated",
            "ticket-thread--chat",
            "ticketMacroPick",
            "manage-macros",
            "data-form=\"macro\"",
            "id=\"ticketAttachment\"",
            "submitTicket",
        ):
            self.assertIn(marker, admin_js)
        status, admin_html, _ = self.admin().request("GET", "/admin")
        self.assertEqual(status, 200)
        for marker in (
            'id="view-funding"', 'id="fundingDetailsForm"',
            'data-form="funding-details"', 'id="manageMacrosBtn"',
            'data-action="manage-macros"', 'id="supportCategoryFilter"',
        ):
            self.assertIn(marker, admin_html)

        status, admin_css, _ = raw_request(self.base, "GET", "/admin.css", opener=anon)
        self.assertEqual(status, 200)
        for marker in (
            ".funding-settings",
            ".accounts-grouped .account-group-row",
            ".ticket-thread--chat",
            ".ticket-reply-tools",
            ".ticket-attach-btn",
            ".macro-list",
        ):
            self.assertIn(marker, admin_css)

        status, i18n_js, _ = raw_request(self.base, "GET", "/i18n.js", opener=anon)
        self.assertEqual(status, 200)
        for key in (
            "investFundPendingManual", "investIncludeReference", "fundingCopied",
            "supportAssistant", "supportAgent", "supportHandoff",
            "supportConnecting", "supportHandoffMessage", "supportHandoffFailed",
            "supportAttachmentType", "supportAttachmentSize", "supportAttachmentRead",
        ):
            self.assertGreaterEqual(i18n_js.count(f"{key}:"), 6, key)
        for phrase in (
            "Payment: 'Pago'",
            "Payment: 'Paiement'",
            "Payment: 'Zahlung'",
            "Payment: 'Thanh toán'",
            "Payment: 'การชำระเงิน'",
            "'Edit budget': 'Modificar el presupuesto'",
            "'Edit budget': 'Modifier le budget'",
            "'Edit budget': 'Budget bearbeiten'",
            "'Edit budget': 'Sửa ngân sách'",
            "'Edit budget': 'แก้ไขงบประมาณ'",
            "'Talk to a person': 'Hablar con una persona'",
            "'Talk to a person': 'Mit einer Person sprechen'",
            "'Talk to a person': 'คุยกับเจ้าหน้าที่'",
            "'Profile photo': 'Foto de perfil'",
            "'No category budgets yet.': 'Aucun budget par catégorie pour le moment.'",
        ):
            self.assertIn(phrase, i18n_js)

    def test_admin_accounts_grouping_and_auto_fill(self):
        admin = self.admin()
        customer = self.customer()

        status, body, _ = customer.request("GET", "/api/admin/accounts")
        self.assertEqual(status, 403, body)

        status, body, _ = admin.request("GET", "/api/admin/accounts")
        self.assertEqual(status, 200, body)
        accounts = body["accounts"]
        groups = body["customers"]
        self.assertEqual(len(accounts), 5)
        self.assertEqual(len(groups), 2)
        self.assertEqual(sum(g["accountCount"] for g in groups), len(accounts))
        alex_group = next(g for g in groups if g["userId"] == self.alex_id)
        priya_group = next(g for g in groups if g["userId"] == self.priya_id)
        self.assertEqual(alex_group["ownerEmail"], "alex@futurebank.test")
        self.assertEqual(alex_group["accountCount"], 3)
        self.assertEqual(priya_group["accountCount"], 2)
        self.assertEqual(
            alex_group["totalBalanceCents"],
            sum(a["balanceCents"] for a in alex_group["accounts"]),
        )
        by_name = {a["name"]: a for a in alex_group["accounts"]}
        checking = by_name["Everyday Checking"]
        savings = by_name["Savings"]

        status, body, _ = admin.request(
            "POST", f"/api/admin/accounts/{checking['id']}/auto-fill", {"years": 2}
        )
        self.assertEqual(status, 400, body)
        self.assertIn("1, 3, 5 or 10", body["error"])
        status, body, _ = customer.request(
            "POST", f"/api/admin/accounts/{checking['id']}/auto-fill", {"years": 1}
        )
        self.assertEqual(status, 403, body)
        status, body, _ = admin.request(
            "POST", "/api/admin/accounts/999999/auto-fill", {"years": 1}
        )
        self.assertEqual(status, 404, body)

        # Close the original savings account so auto-fill has to open a new one.
        status, body, _ = admin.request(
            "POST", f"/api/admin/accounts/{savings['id']}/status", {"status": "closed"}
        )
        self.assertEqual(status, 200, body)
        conn = sqlite3.connect(self.db_path)
        try:
            before_txns = conn.execute(
                "SELECT COUNT(*) FROM transactions WHERE account_id = ?",
                (checking["id"],),
            ).fetchone()[0]
            before_balance = conn.execute(
                "SELECT balance_cents FROM accounts WHERE id = ?", (checking["id"],)
            ).fetchone()[0]
        finally:
            conn.close()

        status, body, _ = admin.request(
            "POST", f"/api/admin/accounts/{checking['id']}/auto-fill", {"years": 3}
        )
        self.assertEqual(status, 200, body)
        self.assertTrue(body["ok"])
        self.assertEqual(body["years"], 3)
        self.assertEqual(body["transactionsCreated"], 36 + 3 * 14)
        self.assertEqual(body["cardsCreated"], 1)
        self.assertEqual(body["accountsCreated"], 1)
        self.assertEqual(body["plansCreated"], 1)
        self.assertEqual(body["accountId"], checking["id"])
        self.assertEqual(body["account"]["id"], checking["id"])

        from datetime import datetime, timedelta, timezone
        now = datetime.now(timezone.utc)
        conn = sqlite3.connect(self.db_path)
        try:
            txn_count = conn.execute(
                "SELECT COUNT(*) FROM transactions WHERE account_id = ?",
                (checking["id"],),
            ).fetchone()[0]
            self.assertGreaterEqual(txn_count, before_txns + body["transactionsCreated"])
            occurred = [
                row[0] for row in conn.execute(
                    "SELECT occurred_at FROM transactions WHERE account_id = ? AND created_by = ?",
                    (checking["id"], self.admin_id),
                )
            ]
            self.assertTrue(occurred)
            for stamp in occurred:
                when = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
                self.assertLessEqual(when, now + timedelta(minutes=5))
                self.assertGreaterEqual(when, now - timedelta(days=3 * 365 + 5))
            balance = conn.execute(
                "SELECT balance_cents FROM accounts WHERE id = ?", (checking["id"],)
            ).fetchone()[0]
            self.assertNotEqual(balance, before_balance)
            active_cards = conn.execute(
                "SELECT COUNT(*) FROM accounts WHERE user_id = ? AND type = 'card' AND status != 'closed'",
                (self.alex_id,),
            ).fetchone()[0]
            self.assertEqual(active_cards, 2)
            active_savings = conn.execute(
                "SELECT COUNT(*) FROM accounts WHERE user_id = ? AND type = 'savings' AND status != 'closed'",
                (self.alex_id,),
            ).fetchone()[0]
            self.assertEqual(active_savings, 1)
            active_plans = conn.execute(
                "SELECT COUNT(*) FROM investments WHERE user_id = ? AND status = 'active'",
                (self.alex_id,),
            ).fetchone()[0]
            self.assertEqual(active_plans, 1)
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM investment_plans").fetchone()[0], 6
            )
        finally:
            conn.close()

        status, body, _ = admin.request("GET", "/api/admin/accounts")
        self.assertEqual(status, 200, body)
        alex_group = next(g for g in body["customers"] if g["userId"] == self.alex_id)
        self.assertEqual(alex_group["accountCount"], 5)
        self.assertTrue(any(
            a["name"] == "High-Yield Savings" and a["status"] == "active"
            for a in alex_group["accounts"]
        ))

    def test_support_chat_upgrades_attachments_auto_reply_handoff_and_macros(self):
        customer = self.customer()
        admin = self.admin()
        png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n0sAAAAASUVORK5CYII="

        status, body, _ = customer.request(
            "POST", "/api/customer/support",
            {
                "subject": "Why is my transfer still pending?",
                "body": "My transfer is still pending after an hour.",
                "category": "transfers",
                "attachment": {"name": "screenshot.png", "mime": "image/png", "data": png},
            },
        )
        self.assertEqual(status, 201, body)
        ticket = body["ticket"]
        ticket_id = ticket["id"]
        self.assertEqual(len(ticket["messages"]), 2)
        self.assertEqual(ticket["messages"][0]["attachment"]["name"], "screenshot.png")
        self.assertEqual(ticket["messages"][0]["attachment"]["mime"], "image/png")
        self.assertTrue(ticket["messages"][0]["attachment"]["dataUrl"].startswith("data:image/png;base64,"))
        auto_reply = ticket["messages"][1]
        self.assertEqual(auto_reply["author"], "support")
        self.assertTrue(auto_reply["auto"])
        self.assertIn("processing step", auto_reply["body"])
        self.assertIsNone(auto_reply["attachment"])
        self.assertFalse(ticket["humanRequested"])

        status, body, _ = admin.request("GET", "/api/admin/support")
        self.assertEqual(status, 200, body)
        inbox = next(t for t in body["tickets"] if t["id"] == ticket_id)
        self.assertEqual(inbox["messages"][0]["attachment"]["name"], "screenshot.png")
        self.assertTrue(inbox["messages"][1]["auto"])
        self.assertFalse(inbox["humanRequested"])

        # Attachment validation: type, encoding and size.
        status, body, _ = customer.request(
            "POST", "/api/customer/support",
            {
                "subject": "Bad file", "body": "Check this", "category": "other",
                "attachment": {"name": "note.txt", "mime": "text/plain", "data": "data:text/plain;base64,aGk="},
            },
        )
        self.assertEqual(status, 400, body)
        self.assertIn("JPEG", body["error"])
        status, body, _ = customer.request(
            "POST", "/api/customer/support",
            {
                "subject": "Bad file", "body": "Check this", "category": "other",
                "attachment": {"name": "broken.png", "mime": "image/png", "data": "not base64!"},
            },
        )
        self.assertEqual(status, 400, body)
        self.assertIn("could not be read", body["error"])
        too_large = "A" * 2_000_004
        status, body, _ = customer.request(
            "POST", "/api/customer/support",
            {
                "subject": "Huge file", "body": "Check this", "category": "other",
                "attachment": {"name": "large.png", "mime": "image/png", "data": too_large},
            },
        )
        self.assertEqual(status, 413, body)
        self.assertIn("1.5 MB", body["error"])

        # Explicit human hand-off is idempotent and switches off the assistant.
        status, body, _ = customer.request(
            "POST", f"/api/customer/support/{ticket_id}/handoff", {}
        )
        self.assertEqual(status, 200, body)
        handed = body["ticket"]
        self.assertTrue(handed["humanRequested"])
        self.assertEqual(len(handed["messages"]), 3)
        self.assertTrue(handed["messages"][-1]["auto"])
        self.assertIn("customer care team", handed["messages"][-1]["body"])
        status, body, _ = customer.request(
            "POST", f"/api/customer/support/{ticket_id}/handoff", {}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(len(body["ticket"]["messages"]), 3)

        status, body, _ = customer.request(
            "POST", f"/api/customer/support/{ticket_id}/messages",
            {"body": "Here is the reference you asked for."},
        )
        self.assertEqual(status, 201, body)
        self.assertEqual(len(body["ticket"]["messages"]), 4)
        self.assertEqual(body["ticket"]["messages"][-1]["author"], "customer")
        self.assertEqual(body["ticket"]["messages"][-1]["body"], "Here is the reference you asked for.")

        # Saved reply macros are seeded and admin-only CRUD works.
        status, body, _ = customer.request("GET", "/api/admin/support/macros")
        self.assertEqual(status, 403, body)
        status, body, _ = admin.request("GET", "/api/admin/support/macros")
        self.assertEqual(status, 200, body)
        self.assertGreaterEqual(len(body["macros"]), 4)
        self.assertIn("Greeting", {m["title"] for m in body["macros"]})
        status, body, _ = admin.request(
            "POST", "/api/admin/support/macros", {"title": "  ", "body": "Text"}
        )
        self.assertEqual(status, 400, body)
        status, body, _ = admin.request(
            "POST", "/api/admin/support/macros",
            {"title": "Follow up", "body": "We are following up on your request."},
        )
        self.assertEqual(status, 201, body)
        macro_id = body["macro"]["id"]
        status, body, _ = admin.request(
            "PATCH", f"/api/admin/support/macros/{macro_id}",
            {"title": "Follow up v2", "body": "Following up again."},
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["macro"]["title"], "Follow up v2")
        status, body, _ = admin.request("GET", "/api/admin/support/macros")
        self.assertIn(macro_id, {m["id"] for m in body["macros"]})
        status, body, _ = admin.request("DELETE", f"/api/admin/support/macros/{macro_id}")
        self.assertEqual(status, 200, body)
        status, body, _ = admin.request("DELETE", f"/api/admin/support/macros/{macro_id}")
        self.assertEqual(status, 404, body)

        # Admin replies can carry attachments and are marked as human replies.
        status, body, _ = admin.request(
            "POST", f"/api/admin/support/{ticket_id}/reply",
            {
                "reply": "Here is your receipt.",
                "status": "answered",
                "attachment": {"name": "receipt.png", "mime": "image/png", "data": png},
            },
        )
        self.assertEqual(status, 200, body)
        last = body["ticket"]["messages"][-1]
        self.assertEqual(last["author"], "support")
        self.assertFalse(last["auto"])
        self.assertEqual(last["body"], "Here is your receipt.")
        self.assertEqual(last["attachment"]["name"], "receipt.png")
        self.assertEqual(last["attachment"]["mime"], "image/png")
        self.assertTrue(last["attachment"]["dataUrl"].startswith("data:image/png;base64,"))

        status, body, _ = admin.request(
            "POST", f"/api/admin/support/{ticket_id}/reply",
            {
                "reply": "", "status": "answered",
                "attachment": {"name": "bad.txt", "mime": "text/plain", "data": "aGk="},
            },
        )
        self.assertEqual(status, 400, body)

        status, body, _ = customer.request("GET", "/api/customer/support")
        self.assertEqual(status, 200, body)
        listed = next(t for t in body["tickets"] if t["id"] == ticket_id)
        self.assertFalse(listed["messages"][-1]["auto"])
        self.assertEqual(listed["messages"][-1]["attachment"]["name"], "receipt.png")
        self.assertTrue(listed["humanRequested"])

    def test_manual_funding_and_support_chat_migration_schema(self):
        conn = sqlite3.connect(self.db_path)
        try:
            tables = {
                row[0] for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                )
            }
            for table in (
                "investment_funding_details", "investment_funding_sessions", "support_macros",
            ):
                self.assertIn(table, tables)

            details = conn.execute(
                "SELECT id, bank_name, account_holder, account_number, routing_number, "
                "swift_code, instructions FROM investment_funding_details"
            ).fetchall()
            self.assertEqual(len(details), 1)
            self.assertEqual(details[0][0], 1)
            self.assertTrue(details[0][1])
            self.assertTrue(details[0][2])
            self.assertTrue(details[0][3])
            self.assertTrue(details[0][4])
            self.assertTrue(details[0][5])
            self.assertIn("processing", details[0][6].lower())

            session_cols = {
                row[1]: row for row in conn.execute(
                    "PRAGMA table_info(investment_funding_sessions)"
                )
            }
            for name in ("id", "user_id", "reference", "status", "expires_at", "created_at", "used_at"):
                self.assertIn(name, session_cols)
            transfer_cols = {
                row[1]: row for row in conn.execute("PRAGMA table_info(investment_transfers)")
            }
            for name in (
                "account_id", "funding_session_id", "sender_name", "sender_bank",
                "reference", "decision_token",
            ):
                self.assertIn(name, transfer_cols)
            self.assertEqual(int(transfer_cols["account_id"][3]), 0)
            index_sql = conn.execute(
                "SELECT sql FROM sqlite_master WHERE type = 'index' "
                "AND name = 'idx_investment_transfers_funding_session'"
            ).fetchone()[0]
            self.assertIn("UNIQUE", index_sql.upper())
            self.assertIn("WHERE funding_session_id IS NOT NULL", index_sql)

            for table, expected in (
                ("support_messages", ("human_requested", "attachment_name", "attachment_mime", "attachment_data")),
                ("support_replies", ("is_auto", "attachment_name", "attachment_mime", "attachment_data")),
            ):
                cols = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
                for name in expected:
                    self.assertIn(name, cols)
            macros = conn.execute("SELECT title FROM support_macros ORDER BY id").fetchall()
            self.assertEqual(len(macros), 4)
            self.assertIn(("Greeting",), macros)
        finally:
            conn.close()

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


    def assert_clean_copy(self, text):
        lower = str(text or "").lower()
        for word in BANNED_CUSTOMER_WORDS:
            self.assertNotIn(word, lower, f"banned customer word {word!r} in: {text!r}")

    def assert_customer_wallet_clean(self, data):
        for item in data.get("notifications", []):
            self.assert_clean_copy(item.get("title"))
            self.assert_clean_copy(item.get("body"))
        for item in data.get("investments", {}).get("transfers", []):
            self.assert_clean_copy(item.get("status"))

    def test_investment_plans_seed_and_admin_crud(self):
        admin = self.admin()
        customer = self.customer()

        status, body, _ = admin.request("GET", "/api/admin/investment-plans")
        self.assertEqual(status, 200, body)
        plans = {p["name"]: p for p in body["plans"]}
        self.assertEqual(len(plans), 6)
        self.assertEqual(plans["Starter"]["investCents"], 100_000)
        self.assertEqual(plans["Starter"]["payoutCents"], 500_000)
        self.assertEqual(plans["Starter"]["termDays"], 30)
        self.assertEqual(plans["Starter"]["icon"], "trend")
        self.assertEqual(plans["Plus"]["investCents"], 1_000_000)
        self.assertEqual(plans["Plus"]["payoutCents"], 5_000_000)
        self.assertEqual(plans["Plus"]["termDays"], 60)
        self.assertEqual(plans["Plus"]["icon"], "trend")
        expected_new = {
            "Real Estate Trust": (250_000, 1_250_000, 45, "blue", "building", 30),
            "Tech Stocks Portfolio": (500_000, 2_500_000, 90, "violet", "chart", 40),
            "Crypto Growth Fund": (150_000, 750_000, 30, "amber", "coins", 50),
            "Balanced Income Fund": (2_000_000, 8_000_000, 120, "slate", "pie", 60),
        }
        for name, (invest, payout, days, accent, icon, order) in expected_new.items():
            plan = plans[name]
            self.assertEqual(plan["investCents"], invest, name)
            self.assertEqual(plan["payoutCents"], payout, name)
            self.assertEqual(plan["termDays"], days, name)
            self.assertEqual(plan["accent"], accent, name)
            self.assertEqual(plan["icon"], icon, name)
            self.assertEqual(plan["sortOrder"], order, name)
            self.assertTrue(plan["enabled"], name)
            self.assertTrue(plan["tagline"], name)

        status, body, _ = customer.request("GET", "/api/admin/investment-plans")
        self.assertEqual(status, 403, body)

        status, body, _ = admin.request(
            "POST", "/api/admin/investment-plans",
            {"name": "Growth", "tagline": "Longer horizon, bigger payout.", "investCents": 250_000,
             "payoutCents": 1_250_000, "termDays": 90, "accent": "violet", "icon": "sparkle",
             "enabled": True, "sortOrder": 70},
        )
        self.assertEqual(status, 201, body)
        growth = body["plan"]
        self.assertEqual(growth["name"], "Growth")
        self.assertEqual(growth["investCents"], 250_000)
        self.assertEqual(growth["icon"], "sparkle")
        self.assertEqual(growth["enabled"], True)

        status, body, _ = admin.request(
            "POST", "/api/admin/investment-plans",
            {"name": "Growth Default Icon", "investCents": 100_000, "payoutCents": 500_000,
             "termDays": 30, "sortOrder": 80},
        )
        self.assertEqual(status, 201, body)
        default_icon_plan = body["plan"]
        self.assertEqual(default_icon_plan["icon"], "trend")
        status, body, _ = admin.request(
            "DELETE", f"/api/admin/investment-plans/{default_icon_plan['id']}"
        )
        self.assertEqual(status, 200, body)

        status, body, _ = admin.request(
            "POST", "/api/admin/investment-plans",
            {"name": "growth", "investCents": 100_000, "payoutCents": 500_000, "termDays": 30},
        )
        self.assertEqual(status, 409, body)

        status, body, _ = admin.request(
            "POST", "/api/admin/investment-plans",
            {"name": "Bad Payout", "investCents": 100_000, "payoutCents": 50_000, "termDays": 30},
        )
        self.assertEqual(status, 400, body)

        status, body, _ = admin.request(
            "POST", "/api/admin/investment-plans",
            {"name": "Bad Icon", "investCents": 100_000, "payoutCents": 500_000,
             "termDays": 30, "icon": "rocket", "sortOrder": 90},
        )
        self.assertEqual(status, 400, body)
        self.assertIn("icon", body["error"].lower())

        status, body, _ = admin.request(
            "PATCH", f"/api/admin/investment-plans/{growth['id']}",
            {"enabled": False, "tagline": "Temporarily closed.", "icon": "pie"},
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["plan"]["enabled"], False)
        self.assertEqual(body["plan"]["tagline"], "Temporarily closed.")
        self.assertEqual(body["plan"]["icon"], "pie")

        data = self.overview(customer)
        visible_plans = {p["name"]: p for p in data["investments"]["plans"]}
        self.assertEqual(
            set(visible_plans),
            {
                "Starter", "Plus", "Real Estate Trust", "Tech Stocks Portfolio",
                "Crypto Growth Fund", "Balanced Income Fund",
            },
        )
        self.assertEqual(visible_plans["Real Estate Trust"]["icon"], "building")
        self.assertEqual(visible_plans["Balanced Income Fund"]["icon"], "pie")
        self.assertEqual(visible_plans["Balanced Income Fund"]["termDays"], 120)
        self.assertEqual(data["investments"]["wallet"]["balanceCents"], 0)
        self.assertEqual(data["investments"]["wallet"]["availableCents"], 0)
        self.assertEqual(data["investments"]["investments"], [])
        self.assertEqual(data["investments"]["transfers"], [])

        status, body, _ = customer.request(
            "POST", "/api/customer/investments", {"planId": growth["id"], "pin": "5678"}
        )
        self.assertEqual(status, 400, body)
        self.assertIn("not available", body["error"])

        status, body, _ = admin.request("GET", "/api/admin/overview")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["stats"]["pendingInvestments"], 0)

        status, body, _ = admin.request("DELETE", f"/api/admin/investment-plans/{growth['id']}")
        self.assertEqual(status, 200, body)
        status, body, _ = admin.request("GET", "/api/admin/investment-plans")
        self.assertNotIn("Growth", {p["name"] for p in body["plans"]})
        status, body, _ = admin.request("DELETE", f"/api/admin/investment-plans/{growth['id']}")
        self.assertEqual(status, 404, body)

    def test_wallet_requests_processing_cancel_and_withdraw(self):
        admin = self.admin()
        customer = self.customer()
        data = self.overview(customer)
        checking = self.find_account(data, "Everyday Checking")
        savings = self.find_account(data, "Savings")
        checking_start = checking["balanceCents"]
        savings_start = savings["balanceCents"]
        txn_count = len(data["transactions"])

        # Admin-managed bank details are seeded and editable through the UI API.
        status, body, _ = admin.request("GET", "/api/admin/investment-funding-details")
        self.assertEqual(status, 200, body)
        defaults = body["details"]
        self.assertTrue(defaults["bankName"])
        self.assertTrue(defaults["accountHolder"])
        self.assertTrue(defaults["accountNumber"])
        self.assertTrue(defaults["routingNumber"])
        self.assertIn("instructions", defaults)
        status, body, _ = customer.request("GET", "/api/admin/investment-funding-details")
        self.assertEqual(status, 403, body)

        status, body, _ = admin.request(
            "PATCH", "/api/admin/investment-funding-details", {"bankName": "   "}
        )
        self.assertEqual(status, 400, body)
        self.assertIn("Bank name", body["error"])
        status, body, _ = admin.request(
            "PATCH", "/api/admin/investment-funding-details",
            {
                "bankName": "Harbor National Bank",
                "accountHolder": "Futurebank Investment Clearing",
                "accountNumber": "9988776655",
                "routingNumber": "011000138",
                "swiftCode": "HARBUS33",
                "instructions": "Send the transfer and include your reference.",
            },
        )
        self.assertEqual(status, 200, body)
        details = body["details"]
        self.assertEqual(details["bankName"], "Harbor National Bank")
        self.assertEqual(details["accountNumber"], "9988776655")
        self.assertEqual(details["routingNumber"], "011000138")
        status, body, _ = admin.request("GET", "/api/admin/investment-funding")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["details"]["bankName"], "Harbor National Bank")

        # Opening Add funds creates a reusable 10-minute reference.
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/funding-session", {}
        )
        self.assertEqual(status, 201, body)
        session = body["session"]
        self.assertEqual(session["status"], "active")
        self.assertEqual(body["details"]["bankName"], "Harbor National Bank")
        self.assertTrue(body["serverNow"])
        self.assertEqual(session["reference"], session["reference"].upper())
        from datetime import datetime
        created = datetime.fromisoformat(session["createdAt"].replace("Z", "+00:00"))
        expires = datetime.fromisoformat(session["expiresAt"].replace("Z", "+00:00"))
        self.assertEqual(round((expires - created).total_seconds()), 600)

        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/funding-session", {}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["session"]["id"], session["id"])
        self.assertEqual(body["session"]["reference"], session["reference"])

        # Refresh expires the old reference and issues a new one.
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/funding-session", {"refresh": True}
        )
        self.assertEqual(status, 201, body)
        refreshed = body["session"]
        self.assertNotEqual(refreshed["id"], session["id"])
        self.assertNotEqual(refreshed["reference"], session["reference"])

        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/fund",
            {
                "sessionId": session["id"], "amountCents": 50_000,
                "senderName": "Alex Morgan", "senderBank": "Harbor National Bank", "pin": "5678",
            },
        )
        self.assertEqual(status, 400, body)
        self.assertIn("expired", body["error"].lower())

        # Validation: sender details, amount, PIN, ownership and expiry.
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/fund",
            {
                "sessionId": refreshed["id"], "amountCents": 50_000,
                "senderName": "Alex Morgan", "senderBank": "Harbor National Bank", "pin": "0000",
            },
        )
        self.assertEqual(status, 401, body)
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/fund",
            {
                "sessionId": refreshed["id"], "amountCents": 500,
                "senderName": "Alex Morgan", "senderBank": "Harbor National Bank", "pin": "5678",
            },
        )
        self.assertEqual(status, 400, body)
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/fund",
            {
                "sessionId": refreshed["id"], "amountCents": 50_000,
                "senderName": "", "senderBank": "Harbor National Bank", "pin": "5678",
            },
        )
        self.assertEqual(status, 400, body)
        self.assertIn("Sender name", body["error"])
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/fund",
            {
                "sessionId": refreshed["id"], "amountCents": 50_000,
                "senderName": "Alex Morgan", "senderBank": " ", "pin": "5678",
            },
        )
        self.assertEqual(status, 400, body)
        self.assertIn("Sender bank", body["error"])
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/fund",
            {
                "sessionId": 999999, "amountCents": 50_000,
                "senderName": "Alex Morgan", "senderBank": "Harbor National Bank", "pin": "5678",
            },
        )
        self.assertEqual(status, 404, body)

        # Expired active sessions are rejected until the customer refreshes.
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute(
                "UPDATE investment_funding_sessions SET expires_at = '2020-01-01T00:00:00Z' "
                "WHERE id = ?",
                (refreshed["id"],),
            )
            conn.commit()
        finally:
            conn.close()
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/fund",
            {
                "sessionId": refreshed["id"], "amountCents": 250_000,
                "senderName": "Alex Morgan", "senderBank": "Harbor National Bank", "pin": "5678",
            },
        )
        self.assertEqual(status, 400, body)
        self.assertIn("expired", body["error"].lower())
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/funding-session", {}
        )
        self.assertEqual(status, 201, body)
        active = body["session"]
        self.assertNotEqual(active["id"], refreshed["id"])

        # Submit a manual transfer: pending, wallet untouched, accounts untouched.
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/fund",
            {
                "sessionId": active["id"], "amountCents": 250_000,
                "senderName": "Alex Morgan", "senderBank": "Harbor National Bank", "pin": "5678",
            },
        )
        self.assertEqual(status, 201, body)
        transfer = body["transfer"]
        self.assertEqual(transfer["status"], "pending")
        self.assertIsNone(transfer["accountId"])
        self.assertEqual(transfer["senderName"], "Alex Morgan")
        self.assertEqual(transfer["senderBank"], "Harbor National Bank")
        self.assertEqual(transfer["reference"], active["reference"])
        self.assertEqual(transfer["fundingSessionId"], active["id"])
        self.assertEqual(body["wallet"]["balanceCents"], 0)
        self.assertEqual(body["wallet"]["pendingDepositCents"], 250_000)
        data = self.overview(customer)
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], checking_start)
        self.assertEqual(self.find_account(data, "Everyday Checking")["heldCents"], 0)
        self.assertEqual(self.find_account(data, "Savings")["balanceCents"], savings_start)
        self.assertEqual(len(data["transactions"]), txn_count)
        self.assert_customer_wallet_clean(data)

        # A funding reference can only be submitted once.
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/fund",
            {
                "sessionId": active["id"], "amountCents": 50_000,
                "senderName": "Alex Morgan", "senderBank": "Harbor National Bank", "pin": "5678",
            },
        )
        self.assertEqual(status, 400, body)
        self.assertIn("already been used", body["error"].lower())

        # Customer cancels before processing: balances stay unchanged.
        status, body, _ = customer.request(
            "POST", f"/api/customer/investment-wallet/transfers/{transfer['id']}/cancel", {}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["transfer"]["status"], "cancelled")
        data = self.overview(customer)
        self.assertEqual(data["investments"]["wallet"]["balanceCents"], 0)
        self.assertEqual(data["investments"]["wallet"]["pendingDepositCents"], 0)
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], checking_start)
        self.assertEqual(self.find_account(data, "Everyday Checking")["heldCents"], 0)
        self.assertEqual(len(data["transactions"]), txn_count)

        # Submit using the reference string, then the back office declines:
        # no checking, savings or wallet balance moves.
        def new_reference():
            status, body, _ = customer.request(
                "POST", "/api/customer/investment-wallet/funding-session", {"refresh": True}
            )
            self.assertEqual(status, 201, body)
            return body["session"]

        declined_session = new_reference()
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/fund",
            {
                "reference": declined_session["reference"], "amountCents": 100_000,
                "senderName": "Alex Morgan", "senderBank": "Harbor National Bank", "pin": "5678",
            },
        )
        self.assertEqual(status, 201, body)
        declined_id = body["transfer"]["id"]
        status, listing, _ = admin.request("GET", "/api/admin/investment-transfers")
        self.assertEqual(status, 200, listing)
        listed = next(t for t in listing["transfers"] if t["id"] == declined_id)
        self.assertEqual(listed["accountId"], None)
        self.assertEqual(listed["reference"], declined_session["reference"])
        self.assertEqual(listed["senderName"], "Alex Morgan")
        status, body, _ = admin.request(
            "POST", f"/api/admin/investment-transfers/{declined_id}", {"action": "decline"}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["transfer"]["status"], "declined")
        data = self.overview(customer)
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], checking_start)
        self.assertEqual(self.find_account(data, "Savings")["balanceCents"], savings_start)
        self.assertEqual(data["investments"]["wallet"]["balanceCents"], 0)
        self.assertEqual(data["investments"]["wallet"]["pendingDepositCents"], 0)
        self.assertEqual(len(data["transactions"]), txn_count)
        self.assert_customer_wallet_clean(data)

        # Complete a $2,500 manual transfer: only the investment wallet is credited.
        funded_session = new_reference()
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/fund",
            {
                "sessionId": funded_session["id"], "amountCents": 250_000,
                "senderName": "Alex Morgan", "senderBank": "Harbor National Bank", "pin": "5678",
            },
        )
        self.assertEqual(status, 201, body)
        funded_id = body["transfer"]["id"]
        status, body, _ = admin.request(
            "POST", f"/api/admin/investment-transfers/{funded_id}", {"action": "approve"}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["transfer"]["status"], "completed")
        data = self.overview(customer)
        checking_funded = self.find_account(data, "Everyday Checking")
        self.assertEqual(checking_funded["balanceCents"], checking_start)
        self.assertEqual(checking_funded["heldCents"], 0)
        self.assertEqual(self.find_account(data, "Savings")["balanceCents"], savings_start)
        self.assertEqual(data["investments"]["wallet"]["balanceCents"], 250_000)
        self.assertEqual(data["investments"]["wallet"]["availableCents"], 250_000)
        self.assertEqual(len(data["transactions"]), txn_count)
        self.assert_customer_wallet_clean(data)

        # Second processing attempt is rejected.
        status, body, _ = admin.request(
            "POST", f"/api/admin/investment-transfers/{funded_id}", {"action": "approve"}
        )
        self.assertEqual(status, 400, body)

        # Withdrawal waits as pending and reserves the wallet amount.
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/withdraw",
            {"accountId": savings["id"], "amountCents": 50_000, "pin": "5678"},
        )
        self.assertEqual(status, 201, body)
        withdraw = body["transfer"]
        self.assertEqual(withdraw["direction"], "withdraw")
        self.assertEqual(body["wallet"]["balanceCents"], 250_000)
        self.assertEqual(body["wallet"]["availableCents"], 200_000)
        self.assertEqual(body["wallet"]["pendingWithdrawalCents"], 50_000)

        # Cannot withdraw beyond available wallet balance.
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/withdraw",
            {"accountId": savings["id"], "amountCents": 250_000, "pin": "5678"},
        )
        self.assertEqual(status, 400, body)

        # Processing the withdrawal moves money to savings.
        status, body, _ = admin.request(
            "POST", f"/api/admin/investment-transfers/{withdraw['id']}", {"action": "approve"}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["transfer"]["status"], "completed")
        data = self.overview(customer)
        self.assertEqual(data["investments"]["wallet"]["balanceCents"], 200_000)
        self.assertEqual(self.find_account(data, "Savings")["balanceCents"], savings_start + 50_000)

        # A declined withdrawal leaves the wallet balance untouched.
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/withdraw",
            {"accountId": savings["id"], "amountCents": 100_000, "pin": "5678"},
        )
        self.assertEqual(status, 201, body)
        status, body, _ = admin.request(
            "POST", f"/api/admin/investment-transfers/{body['transfer']['id']}", {"action": "decline"}
        )
        self.assertEqual(status, 200, body)
        data = self.overview(customer)
        self.assertEqual(data["investments"]["wallet"]["balanceCents"], 200_000)
        self.assertEqual(data["investments"]["wallet"]["availableCents"], 200_000)
        self.assert_customer_wallet_clean(data)

        # Admin overview counts pending queues.
        status, overview, _ = admin.request("GET", "/api/admin/overview")
        self.assertEqual(status, 200, overview)
        self.assertGreaterEqual(overview["stats"]["pendingInvestmentTransfers"], 0)
        self.assertGreaterEqual(overview["stats"]["investmentWalletBalanceCents"], 200_000)

    def test_investment_full_cycle_maturity_payout_and_concurrency(self):
        admin = self.admin()
        admin2 = self.admin()
        customer = self.customer()
        data = self.overview(customer)
        checking = self.find_account(data, "Everyday Checking")
        savings = self.find_account(data, "Savings")
        plans = {p["name"]: p for p in data["investments"]["plans"]}

        def fund_wallet(amount):
            status, body, _ = customer.request(
                "POST", "/api/customer/investment-wallet/funding-session", {}
            )
            self.assertIn(status, (200, 201), body)
            status, body, _ = customer.request(
                "POST", "/api/customer/investment-wallet/fund",
                {
                    "sessionId": body["session"]["id"], "amountCents": amount,
                    "senderName": "Alex Morgan", "senderBank": "Meridian Trust Bank", "pin": "5678",
                },
            )
            self.assertEqual(status, 201, body)
            status, body, _ = admin.request(
                "POST", f"/api/admin/investment-transfers/{body['transfer']['id']}", {"action": "approve"}
            )
            self.assertEqual(status, 200, body)

        fund_wallet(200_000)  # $2,000 wallet via manual bank transfer

        # Investing requires available wallet balance and the right PIN.
        status, body, _ = customer.request(
            "POST", "/api/customer/investments", {"planId": plans["Starter"]["id"], "pin": "0000"}
        )
        self.assertEqual(status, 401, body)
        status, body, _ = customer.request(
            "POST", "/api/customer/investments", {"planId": plans["Plus"]["id"], "pin": "5678"}
        )
        self.assertEqual(status, 400, body)

        status, body, _ = customer.request(
            "POST", "/api/customer/investments", {"planId": plans["Starter"]["id"], "pin": "5678"}
        )
        self.assertEqual(status, 201, body)
        first = body["investment"]
        self.assertEqual(first["status"], "pending")
        self.assertEqual(first["investCents"], 100_000)
        self.assertEqual(first["payoutCents"], 500_000)
        self.assertEqual(body["wallet"]["pendingInvestmentCents"], 100_000)
        self.assertEqual(body["wallet"]["availableCents"], 100_000)

        # Second Starter is affordable while the first is pending; third is not.
        status, body, _ = customer.request(
            "POST", "/api/customer/investments", {"planId": plans["Starter"]["id"], "pin": "5678"}
        )
        self.assertEqual(status, 201, body)
        second = body["investment"]
        status, body, _ = customer.request(
            "POST", "/api/customer/investments", {"planId": plans["Starter"]["id"], "pin": "5678"}
        )
        self.assertEqual(status, 400, body)

        # Customer cancels the second pending investment.
        status, body, _ = customer.request(
            "POST", f"/api/customer/investments/{second['id']}/cancel", {}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["investment"]["status"], "cancelled")
        self.assertEqual(body["wallet"]["pendingInvestmentCents"], 100_000)
        self.assertEqual(body["wallet"]["availableCents"], 100_000)

        # Admin activates the first investment.
        status, body, _ = admin.request(
            "POST", f"/api/admin/investments/{first['id']}", {"action": "approve"}
        )
        self.assertEqual(status, 200, body)
        active = body["investment"]
        self.assertEqual(active["status"], "active")
        self.assertTrue(active["startedAt"])
        self.assertTrue(active["maturesAt"])
        self.assertGreater(active["maturesAt"], active["startedAt"])
        data = self.overview(customer)
        self.assertEqual(data["investments"]["wallet"]["balanceCents"], 100_000)
        self.assertEqual(data["investments"]["wallet"]["activeInvestCents"], 100_000)
        self.assertEqual(data["investments"]["wallet"]["activePayoutCents"], 500_000)

        # Payout before maturity is blocked.
        status, body, _ = admin.request("POST", f"/api/admin/investments/{first['id']}/payout", {})
        self.assertEqual(status, 400, body)
        self.assertIn("maturity", body["error"].lower())

        # Backdate maturity and release the payout into the investment wallet.
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute("UPDATE investments SET matures_at = '2020-01-01T00:00:00Z' WHERE id = ?", (first["id"],))
            conn.commit()
        finally:
            conn.close()
        status, body, _ = admin.request("POST", f"/api/admin/investments/{first['id']}/payout", {})
        self.assertEqual(status, 200, body)
        self.assertEqual(body["investment"]["status"], "matured")
        self.assertTrue(body["investment"]["maturedAt"])
        data = self.overview(customer)
        self.assertEqual(data["investments"]["wallet"]["balanceCents"], 600_000)
        self.assertEqual(data["investments"]["wallet"]["availableCents"], 600_000)

        status, body, _ = admin.request("POST", f"/api/admin/investments/{first['id']}/payout", {})
        self.assertEqual(status, 400, body)

        # Concurrent payout release applies exactly once.
        status, body, _ = customer.request(
            "POST", "/api/customer/investments", {"planId": plans["Starter"]["id"], "pin": "5678"}
        )
        self.assertEqual(status, 201, body)
        third = body["investment"]
        status, body, _ = admin.request(
            "POST", f"/api/admin/investments/{third['id']}", {"action": "approve"}
        )
        self.assertEqual(status, 200, body)
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute("UPDATE investments SET matures_at = '2020-01-01T00:00:00Z' WHERE id = ?", (third["id"],))
            conn.commit()
        finally:
            conn.close()
        barrier = threading.Barrier(2)
        results = [None, None]

        def payout(index, client):
            barrier.wait()
            results[index] = client.request(
                "POST", f"/api/admin/investments/{third['id']}/payout", {}
            )

        t1 = threading.Thread(target=payout, args=(0, admin))
        t2 = threading.Thread(target=payout, args=(1, admin2))
        t1.start()
        t2.start()
        t1.join(timeout=10)
        t2.join(timeout=10)
        self.assertFalse(t1.is_alive())
        self.assertFalse(t2.is_alive())
        self.assertEqual(sorted(r[0] for r in results), [200, 400], results)
        data = self.overview(customer)
        # 600,000 - 100,000 stake + 500,000 payout = 1,000,000.
        self.assertEqual(data["investments"]["wallet"]["balanceCents"], 1_000_000)

        # Plus plan: $10,000 becomes $50,000 at 60-day maturity.
        fund_wallet(1_000_000)
        status, body, _ = customer.request(
            "POST", "/api/customer/investments", {"planId": plans["Plus"]["id"], "pin": "5678"}
        )
        self.assertEqual(status, 201, body)
        plus = body["investment"]
        self.assertEqual(plus["investCents"], 1_000_000)
        self.assertEqual(plus["payoutCents"], 5_000_000)
        status, body, _ = admin.request(
            "POST", f"/api/admin/investments/{plus['id']}", {"action": "approve"}
        )
        self.assertEqual(status, 200, body)
        active_plus = body["investment"]
        from datetime import datetime, timezone
        started = datetime.fromisoformat(active_plus["startedAt"].replace("Z", "+00:00"))
        matures = datetime.fromisoformat(active_plus["maturesAt"].replace("Z", "+00:00"))
        self.assertEqual(round((matures - started).total_seconds() / 86400), 60)
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute("UPDATE investments SET matures_at = '2020-01-01T00:00:00Z' WHERE id = ?", (plus["id"],))
            conn.commit()
        finally:
            conn.close()
        status, body, _ = admin.request("POST", f"/api/admin/investments/{plus['id']}/payout", {})
        self.assertEqual(status, 200, body)
        data = self.overview(customer)
        # 1,000,000 carried over + 1,000,000 new funding - 1,000,000 stake + 5,000,000 payout = 6,000,000.
        self.assertEqual(data["investments"]["wallet"]["balanceCents"], 6_000_000)
        self.assertEqual(data["investments"]["wallet"]["activePayoutCents"], 0)
        self.assert_customer_wallet_clean(data)

        # Admin decline of a pending investment leaves the wallet intact.
        status, body, _ = customer.request(
            "POST", "/api/customer/investments", {"planId": plans["Starter"]["id"], "pin": "5678"}
        )
        self.assertEqual(status, 201, body)
        pending_id = body["investment"]["id"]
        status, body, _ = admin.request(
            "POST", f"/api/admin/investments/{pending_id}", {"action": "decline"}
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["investment"]["status"], "declined")
        data = self.overview(customer)
        self.assertEqual(data["investments"]["wallet"]["balanceCents"], 6_000_000)
        self.assert_customer_wallet_clean(data)

        # Matured payout can be withdrawn back to checking.
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/withdraw",
            {"accountId": checking["id"], "amountCents": 500_000, "pin": "5678"},
        )
        self.assertEqual(status, 201, body)
        status, body, _ = admin.request(
            "POST", f"/api/admin/investment-transfers/{body['transfer']['id']}", {"action": "approve"}
        )
        self.assertEqual(status, 200, body)
        data = self.overview(customer)
        self.assertEqual(data["investments"]["wallet"]["balanceCents"], 5_500_000)

    def test_funding_session_cancel_expires_reference_without_moving_funds(self):
        admin = self.admin()
        customer = self.customer()
        data = self.overview(customer)
        checking = self.find_account(data, "Everyday Checking")
        savings = self.find_account(data, "Savings")
        checking_start = checking["balanceCents"]
        savings_start = savings["balanceCents"]
        txn_count = len(data["transactions"])

        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/funding-session", {}
        )
        self.assertEqual(status, 201, body)
        first = body["session"]
        self.assertEqual(first["status"], "active")

        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/funding-session/cancel",
            {"sessionId": first["id"]},
        )
        self.assertEqual(status, 200, body)
        self.assertTrue(body["ok"])
        self.assertEqual(body["session"]["id"], first["id"])
        self.assertEqual(body["session"]["status"], "expired")
        self.assertTrue(body["serverNow"])

        data = self.overview(customer)
        self.assertEqual(data["investments"]["wallet"]["balanceCents"], 0)
        self.assertEqual(data["investments"]["wallet"]["pendingDepositCents"], 0)
        self.assertEqual(data["investments"]["transfers"], [])
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], checking_start)
        self.assertEqual(self.find_account(data, "Everyday Checking")["heldCents"], 0)
        self.assertEqual(self.find_account(data, "Savings")["balanceCents"], savings_start)
        self.assertEqual(len(data["transactions"]), txn_count)

        # The cancelled reference can no longer be used for a transfer.
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/fund",
            {
                "sessionId": first["id"], "amountCents": 50_000,
                "senderName": "Alex Morgan", "senderBank": "Harbor National Bank", "pin": "5678",
            },
        )
        self.assertEqual(status, 400, body)
        self.assertIn("expired", body["error"].lower())

        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/funding-session/cancel",
            {"sessionId": 999999},
        )
        self.assertEqual(status, 404, body)
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/funding-session/cancel",
            {"sessionId": "not-a-number"},
        )
        self.assertEqual(status, 400, body)
        status, body, _ = admin.request(
            "POST", "/api/customer/investment-wallet/funding-session/cancel", {}
        )
        self.assertEqual(status, 403, body)

        # Opening Add funds after a cancel issues a fresh active reference.
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/funding-session", {}
        )
        self.assertEqual(status, 201, body)
        second = body["session"]
        self.assertNotEqual(second["id"], first["id"])
        self.assertEqual(second["status"], "active")

        # Cancel without an explicit id expires the active reference.
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/funding-session/cancel", {}
        )
        self.assertEqual(status, 200, body)
        self.assertTrue(body["ok"])
        self.assertEqual(body["session"]["id"], second["id"])
        self.assertEqual(body["session"]["status"], "expired")

        data = self.overview(customer)
        self.assertEqual(data["investments"]["wallet"]["balanceCents"], 0)
        self.assertEqual(data["investments"]["wallet"]["pendingDepositCents"], 0)
        self.assertEqual(data["investments"]["transfers"], [])
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], checking_start)
        self.assertEqual(self.find_account(data, "Savings")["balanceCents"], savings_start)
        self.assertEqual(len(data["transactions"]), txn_count)

        # A reference that already funded a pending transfer is not cancelled.
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/funding-session", {}
        )
        self.assertEqual(status, 201, body)
        third = body["session"]
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/fund",
            {
                "sessionId": third["id"], "amountCents": 50_000,
                "senderName": "Alex Morgan", "senderBank": "Harbor National Bank", "pin": "5678",
            },
        )
        self.assertEqual(status, 201, body)
        self.assertEqual(body["transfer"]["status"], "pending")
        status, body, _ = customer.request(
            "POST", "/api/customer/investment-wallet/funding-session/cancel",
            {"sessionId": third["id"]},
        )
        self.assertEqual(status, 400, body)
        self.assertIn("already been used", body["error"].lower())
        data = self.overview(customer)
        pending = [
            t for t in data["investments"]["transfers"]
            if t.get("fundingSessionId") == third["id"]
        ]
        self.assertTrue(pending)
        self.assertEqual(pending[0]["status"], "pending")
        self.assertEqual(data["investments"]["wallet"]["balanceCents"], 0)
        self.assertEqual(data["investments"]["wallet"]["pendingDepositCents"], 50_000)
        self.assertEqual(self.find_account(data, "Everyday Checking")["balanceCents"], checking_start)
        self.assertEqual(self.find_account(data, "Savings")["balanceCents"], savings_start)
        self.assertEqual(len(data["transactions"]), txn_count)
        self.assert_customer_wallet_clean(data)

    def test_investments_migration_tables_and_indexes(self):
        conn = sqlite3.connect(self.db_path)
        try:
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
            for table in ("investment_plans", "investment_wallets", "investment_transfers", "investments"):
                self.assertIn(table, tables)
            plans = conn.execute(
                "SELECT name, invest_cents, payout_cents, term_days, accent, icon "
                "FROM investment_plans ORDER BY sort_order"
            ).fetchall()
            self.assertEqual(plans, [
                ("Starter", 100_000, 500_000, 30, "emerald", "trend"),
                ("Plus", 1_000_000, 5_000_000, 60, "navy", "trend"),
                ("Real Estate Trust", 250_000, 1_250_000, 45, "blue", "building"),
                ("Tech Stocks Portfolio", 500_000, 2_500_000, 90, "violet", "chart"),
                ("Crypto Growth Fund", 150_000, 750_000, 30, "amber", "coins"),
                ("Balanced Income Fund", 2_000_000, 8_000_000, 120, "slate", "pie"),
            ])
            plan_cols = {r[1] for r in conn.execute("PRAGMA table_info(investment_plans)")}
            self.assertIn("icon", plan_cols)
            for table in ("investment_transfers", "investments"):
                cols = {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}
                self.assertIn("decision_token", cols)
            indexes = {
                r[0] for r in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN "
                    "('investment_plans', 'investment_wallets', 'investment_transfers', 'investments')"
                )
            }
            self.assertIn("idx_investment_plans_name", indexes)
            self.assertIn("idx_investments_status", indexes)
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
        self.assertIn('name="theme-color" content="#F8F6F0"', body)
        self.assertIn('src="/theme.js"', body)
        self.assertIn('href="/editorial.css"', body)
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
