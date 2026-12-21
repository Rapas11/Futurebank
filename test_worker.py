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
            for table in ("presence", "typing", "login_failures", "support_messages", "support_replies"):
                self.assertIn(table, tables)
            for table in ("wire_requests", "card_requests", "loans", "deposits", "money_requests"):
                columns = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
                self.assertIn("decision_token", columns)
            mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
            self.assertEqual(str(mode).lower(), "delete")
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
